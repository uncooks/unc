import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { describeDbError } from "@/server/db/error";
import * as toolchainsSync from "@/server/runtime/toolchains-sync";
import * as runtimeHandshake from "@/server/runtime/signals/handshake";
import { observeShortLockTimeout, installAgentErrorAudit } from "../helpers/postgres-task-state";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import * as rowLocks from "@/server/db/row-lock-busy";
import { contentionRetryClock } from "@/server/db/retry";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import type { ConsoleArgs } from "@/server/logging/console-args";
import { expectPostgresPoolEvictions } from "../helpers/postgres-pool-ownership";
import * as drainLanes from "@/server/engine/pending-input-drain-lanes";
import * as delivery from "@/server/engine/delivery";
import * as pendingInputOutbox from "@/server/engine/pending-input-outbox";
import { publicationGateTimeouts } from "@/server/replica/publication-gate";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskEntityMutationBoundary } from "@/server/task-state/entity-mutation";
import { InMemoryTaskEntityStore } from "@/server/task-state/entity-store";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { deadlockCount, installTriggerGate } from "../helpers/postgres-lock-probes";
import * as inputReadiness from "@/server/task-state/input-readiness";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { openRound } from "@/server/engine/validation-rounds";
import { createLoadMeasurement, LoadOperations } from "../helpers/load-measurement";
import { updateTaskPolicy } from "../helpers/fixtures";
import { getColumns } from "drizzle-orm";
import { accountKeys, roles, runtimeStateStreamCursors } from "@/server/db/schema";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { registerUserSubscriber } from "@/server/ui/user-hub";
import { RuntimeSignalLanes } from "@/server/runtime/signal-lanes";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import { appRouter } from "@/server/trpc/router";
import { advanceRuntimeSignalPrefix } from "@/server/runtime/state-stream-order";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as eventPublisher from "@/server/engine/events";
import * as publicationBatches from "@/server/replica/publication-batch";
import * as liveMcpConfig from "@/server/mcp/live-config";
import { drainTaskQuiescenceJobs } from "@/server/engine/task-quiescence-job";
import { drainTaskTelemetryPublications } from "@/server/engine/task-telemetry-publication";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { verifyAgentLifecycleProjection } from "../helpers/lifecycle-projection";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { localReadySessions, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { pauseTaskExecution } from "@/server/engine/task-pause";
import { pushCoordinatorIfDirty } from "@/server/engine/push";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { flushBackgroundWork } from "@/server/engine/background";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { claimDueWakeups, completeWakeup, requestDispatch } from "@/server/scheduler/wakeups";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { writeFileSync, readFileSync, unlinkSync } from "node:fs";
import {
  RUNTIME_LOAD_N100_BUDGETS,
  RUNTIME_LOAD_N100_CLAIM_POLL_STATEMENTS,
  SCHEDULER_DEMAND_LOAD_BUDGETS,
  SCHEDULER_PASS_WITNESS_BUDGETS,
} from "./sql-budgets";
import * as longIdleWorkers from "@/server/engine/long-idle-workers";
import { readSchedulerLongIdleWorkersCandidates } from "@/server/scheduler/tick";
import {
  controlPlaneToRuntimeMessageSchema,
  PINNED_PUBLICATION_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  TOOLCHAINS_CAPABILITY,
  listAgentIdsResultSchema,
  signalAckSchema,
  signalRejectSchema,
  signalEnvelopeSchema,
  type RuntimeSignal,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  socketCheckpoint,
  startRuntimeWsTestServer,
  type RuntimeWsTestServerOptions,
} from "../helpers/runtime-ws-server";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { must, waitFor } from "../helpers/assert";
import { drainDueJob } from "../helpers/drain-due-job";
import {
  accumulateSqlBudgetRuns,
  calibrateConcurrentBudget,
  attributeSqlLoadWindow,
  formatSqlFamilyDeltas,
  type SqlCheckout,
  type SqlQuery,
  inSqlPhase,
  normalizeSql,
  sqlPhaseLabel,
  sqlCounts,
  valueRange,
  writeSqlBudgetSection,
} from "../helpers/sql-budget";
import { ulid } from "ulid";
import {
  agents,
  accountIntegrations,
  accountIntegrationProjects,
  mcpConfigDeliveries,
  appRelations,
  events,
  pendingAgentInputs,
  members,
  artifacts,
  gitPushRequests,
  resultAttempts,
  users,
  taskChannels,
  runtimeSignalReceiptRetention,
  taskEffects,
  taskStates,
  taskAgentResumeOwners,
  taskAgentPauseScopes,
  runtimeSignalReceipts,
  runtimeSignalRejections,
  runtimes,
  tasks,
} from "@/server/db/schema";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  handleRuntimeSignal,
  maybeProbeClaudeUsage,
  triggerClaudeUsageProbe,
  RuntimeSignalReceiptIdentityConflictError,
  runtimeSignalReceiptSweepSql,
  withRuntimeSignalReceiptSweepPlan,
} from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runtimeSignalReceiptIdentity } from "@/server/runtime/signal-receipt-identity";
import {
  createValidatorTopology,
  DEFAULT_FIXTURE_REPOSITORY,
  scaffoldTask,
} from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { makeGate, pauseBeforeFirstTransaction } from "../helpers/db-gate";
import type { TestDb } from "../helpers/db";
import { testSignalContext } from "../helpers/runtime-signal";
import {
  closePool,
  createPostgresTestEnv,
  runPostgresCleanup,
  gateBeforeCommit,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  settleState,
  type ObservedPostgresQuery,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  expectBoundedScans,
  nodes,
  planRoot,
  type ExplainRow,
  type PlanNode,
} from "../helpers/postgres-plan";

const RECEIPT_HOT_PATH_BATCH = 20;

describePostgres("ordered runtime signal receipt interleavings", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let statements: string[] = [];
  let measuring = false;
  const background: (() => Promise<void>)[] = [];
  // Socket background writers run outside each receipt's statement budget.
  const receiptContext = (...args: Parameters<typeof testSignalContext>) =>
    testSignalContext({
      ...args[0],
      scheduleBackground: (work) => {
        background.push(work);
      },
    });
  async function drainBackground() {
    for (const work of background.splice(0)) await work();
  }
  afterEach(drainBackground);
  const completionCounts: number[][] = [];
  const replayCounts: number[][] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "runtime-signal-receipts",
      schema: { kind: "app" },
    });
    session = await env.session("runtime signal receipts", {
      onQuery: (query) => {
        if (measuring) statements.push(query);
      },
    });
    setTestDb(session.db);
  }, 120_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture(
    coordinatorState: "unknown" | "working" = "unknown",
    withWorker = false,
    taskStatus: "running" | "planning" = "running",
    withoutLifecycle = false,
    pid?: number,
    runtimeIdentity = `runtime-${crypto.randomUUID()}`,
  ) {
    const scaffold = await scaffoldTask(session.db, {
      withWorker,
      taskStatus,
      withoutLifecycle,
      coordinatorState,
      taskSlug: `ordered-race-${crypto.randomUUID().slice(0, 8)}`,
    });
    const runtimeId = runtimeIdentity;
    await session.db.insert(runtimes).values({
      id: runtimeId,
      accountId: scaffold.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
    });
    await seedRuntimeAuthorityGates(session.db);
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    await session.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
        lastUsageProbeAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await setRuntimeStateStream(session.db, runtimeId, { epoch: streamEpoch, sequence: 0 });
    await session.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
    await session.db
      .update(agents)
      .set({ runtimeId })
      .where(eq(agents.id, scaffold.coordinator.id));
    const authority = sessionAuthority(runtimeId, connectionId, 1);
    const spawnIncarnationId = crypto.randomUUID();
    const turnEpoch = 4;
    await session.db
      .update(agents)
      .set({
        turnIncarnationId: spawnIncarnationId,
        turnEpoch,
        ...(pid === undefined ? {} : { pid }),
      })
      .where(eq(agents.id, scaffold.coordinator.id));
    await seedAgentLifecycleProjection(session.db, scaffold.coordinator.id);
    if (scaffold.worker) {
      await session.db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: spawnIncarnationId, turnEpoch })
        .where(eq(agents.id, scaffold.worker.id));
      await seedAgentLifecycleProjection(session.db, scaffold.worker.id);
    }
    return {
      scaffold,
      runtimeId,
      connectionId,
      streamEpoch,
      authority,
      spawnIncarnationId,
      turnEpoch,
    };
  }

  it.each(["ContextLength", "TokenUsage", "ClaudeUsageReport", "CodexUsageReport"] as const)(
    "rolls back %s on a busy owner row and applies it once after release",
    async (type) => {
      const f = await fixture("working");
      const agentId = f.scaffold.coordinator.id;
      const isReport = type === "ClaudeUsageReport" || type === "CodexUsageReport";
      const holder = await env.session("usage and telemetry row holder");
      const trace = instrumentPostgresPool(session.db.$client);
      const lock = vi.spyOn(rowLocks, "acquireRowLocks");
      const signalId = crypto.randomUUID();
      const identity = {
        agentId: String(agentId),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
      };
      const capturedAt = new Date().toISOString();
      const signal: RuntimeSignal =
        type === "ContextLength"
          ? {
              type,
              ...identity,
              turnEpoch: f.turnEpoch,
              tokensUsed: 100,
              tokensMax: 200_000,
              compactions: 0,
            }
          : type === "TokenUsage"
            ? {
                type,
                ...identity,
                usage: {
                  inputTokens: 10,
                  outputTokens: 3,
                  cacheReadInputTokens: 2,
                  cacheCreationInputTokens: 1,
                },
              }
            : type === "ClaudeUsageReport"
              ? { type, capturedAt, fiveHour: { utilizationPct: 41 } }
              : { type, capturedAt, primary: { utilizationPct: 41, windowDurationMins: 300 } };
      const receipts = () =>
        env.readCommitted<{ result: string }>(
          "SELECT result FROM runtime_signal_receipts WHERE runtime_id=$1 AND signal_id=$2",
          [f.runtimeId, signalId],
        );
      const eventsForAgent = () =>
        env.readCommitted(
          "SELECT id FROM events WHERE task_id=$1 AND event_type=$2 AND agent_id=$3",
          [f.scaffold.taskId, type, agentId],
        );
      const ownerUsage = () =>
        isReport
          ? env.readCommitted("SELECT last_usage FROM runtimes WHERE id=$1", [f.runtimeId])
          : env.readCommitted("SELECT token_usage FROM agents WHERE id=$1", [agentId]);
      const priorUsage = await ownerUsage();
      expect(priorUsage).toHaveLength(1);
      let done: Promise<object> | undefined;
      try {
        await holder.query("BEGIN");
        if (isReport)
          await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE", [
            f.runtimeId,
          ]);
        else await holder.query("SELECT id FROM agents WHERE id=$1 FOR NO KEY UPDATE", [agentId]);
        trace.start();
        const context = receiptContext({
          signalId,
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          sessionAuthority: f.authority,
        });
        if (signal.type === "TokenUsage") {
          // A held but obsolete owner is absent, not a reason to retry.
          for (const obsolete of [
            { ...signal, executionGeneration: 1 },
            { ...signal, spawnIncarnationId: crypto.randomUUID() },
          ]) {
            await expect(handleRuntimeSignal(obsolete, context)).resolves.toMatchObject({
              ack: "none",
            });
          }
          expect(lock.mock.settledResults).toEqual([
            { type: "fulfilled", value: [] },
            { type: "fulfilled", value: [] },
          ]);
        }
        const work = handleRuntimeSignal(signal, context);
        done = Promise.allSettled([work]);
        const claim = (sql: string) =>
          isReport
            ? sql.includes('update "runtimes" set "last_usage"')
            : type === "TokenUsage"
              ? sql.includes('update "agents" set "token_usage"')
              : /from "agents".*for share/i.test(sql);
        const skipped = () => rolledBackSkip(trace.queries, claim);
        await waitFor(() => skipped() !== undefined);
        expect(
          lock.mock.settledResults.find((result) => result.type === "rejected")?.value,
        ).toBeInstanceOf(rowLocks.RowLockBusyError);
        expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
        expect(await settleState(work)).toBe("pending");
        expect(await receipts()).toEqual([]);
        expect(await eventsForAgent()).toEqual([]);
        expect(await ownerUsage()).toEqual(priorUsage);
        await holder.query("COMMIT");
        await expect(work).resolves.toMatchObject({ ack: isReport ? "completed" : "none" });
        expect(
          trace.queries.some(
            (query) =>
              query.transaction !== skipped()?.transaction &&
              query.rowCount === 1 &&
              claim(query.sql) &&
              /skip locked/i.test(query.sql),
          ),
        ).toBe(true);
        if (isReport) {
          expect(await receipts()).toEqual([{ result: "completed" }]);
          const [row] = await session.db
            .select({ usage: runtimes.lastUsage })
            .from(runtimes)
            .where(eq(runtimes.id, f.runtimeId));
          expect(row?.usage).toMatchObject({
            [type === "ClaudeUsageReport" ? "claude" : "codex"]: { capturedAt },
          });
        } else {
          expect(await eventsForAgent()).toHaveLength(1);
          if (type === "TokenUsage") {
            const [row] = await session.db
              .select({ usage: agents.tokenUsage })
              .from(agents)
              .where(eq(agents.id, agentId));
            expect(row?.usage).toMatchObject({
              main: signal.type === "TokenUsage" ? signal.usage : {},
            });
          }
        }
        expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
        await done;
        trace.restore();
        lock.mockRestore();
        await holder.end();
      }
    },
  );

  it.each(["due", "volume", "volume exhaustion", "unblock"] as const)(
    "retries the opportunistic usage %s write without a driver error",
    async (operation) => {
      const f = await fixture("working");
      const agent = f.scaffold.coordinator;
      const signal = agentMessageSignal(f, 1);
      const probe = () =>
        maybeProbeClaudeUsage(session.db, f.runtimeId, agent.id, signal, f.authority);
      const state = async () =>
        (
          await env.readCommitted<{
            events: number;
            seq: number;
            dueAt: Date | null;
            taskId: string | null;
            blockedAt: Date | null;
          }>(
            `SELECT events_since_last_usage_probe AS events, usage_probe_seq::int AS seq,
                    usage_probe_due_at AS "dueAt", usage_probe_task_id AS "taskId",
                    usage_probe_blocked_at AS "blockedAt"
               FROM runtimes WHERE id=$1`,
            [f.runtimeId],
          )
        )[0];
      if (operation === "unblock")
        await session.db
          .update(runtimes)
          .set({ usageProbeBlockedAt: new Date() })
          .where(eq(runtimes.id, f.runtimeId));
      const initial = await state();
      for (let i = 0; operation.startsWith("volume") && i < 9; ++i) await probe();
      const holder = await env.session("opportunistic usage row holder");
      const trace = instrumentPostgresPool(session.db.$client);
      const lock = vi.spyOn(rowLocks, "acquireRowLocks");
      let done: Promise<object> | undefined;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE", [f.runtimeId]);
        trace.start();
        let now = 0;
        const clock = vi.spyOn(contentionRetryClock, "now");
        const backoff = vi.spyOn(contentionRetryClock, "sleep");
        const retry = makeGate();
        clock.mockImplementation(() => now);
        backoff.mockImplementation(async () => {
          retry.arrive();
          if (operation === "volume exhaustion") now += 2000;
          else await retry.released;
        });
        try {
          const work =
            operation === "due"
              ? triggerClaudeUsageProbe(
                  session.db,
                  { agentConfig: { type: "claude", model: "opus" }, runtimeId: f.runtimeId },
                  f.scaffold.taskId,
                  f.authority,
                )
              : probe();
          done = Promise.allSettled([work]);
          const claim = (sql: string) =>
            sql.includes(
              operation === "due"
                ? 'update "runtimes" set "usage_probe_due_at"'
                : operation === "unblock"
                  ? 'update "runtimes" set "usage_probe_blocked_at"'
                  : 'update "runtimes" set "events_since_last_usage_probe"',
            );
          const skipped = () => rolledBackSkip(trace.queries, claim);
          await waitFor(() => skipped() !== undefined);
          expect(
            lock.mock.settledResults.find((result) => result.type === "rejected")?.value,
          ).toBeInstanceOf(rowLocks.RowLockBusyError);
          expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
          expect(await state()).toEqual(initial);
          if (operation === "volume exhaustion") {
            await expect(work).rejects.toBeInstanceOf(LockContentionBusyError);
          }
          await holder.query("COMMIT");
          retry.release();
          if (operation === "volume exhaustion") await probe();
          else await work;
          expect(
            trace.queries.some(
              (query) =>
                query.transaction !== skipped()?.transaction &&
                query.rowCount === 1 &&
                claim(query.sql) &&
                /skip locked/i.test(query.sql),
            ),
          ).toBe(true);
          const resumed = await state();
          expect(resumed).toMatchObject({
            events:
              (initial?.events ?? 0) +
              (operation === "volume" ? 10 : operation === "volume exhaustion" ? 11 : 0),
            seq: (initial?.seq ?? 0) + Number(operation === "due"),
          });
          if (operation === "due") {
            expect(resumed?.dueAt).toBeInstanceOf(Date);
            expect(resumed?.taskId).toBe(f.scaffold.taskId);
          } else {
            expect(resumed?.dueAt).toEqual(initial?.dueAt);
            expect(resumed?.taskId).toBe(initial?.taskId);
          }
          if (operation === "unblock") {
            expect(initial?.blockedAt).toBeInstanceOf(Date);
            expect(resumed?.blockedAt).toBeNull();
          }
          expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
        } finally {
          retry.release();
          clock.mockRestore();
          backoff.mockRestore();
        }
      } finally {
        await holder.query("ROLLBACK");
        await done;
        trace.restore();
        lock.mockRestore();
        await holder.end();
      }
    },
  );

  it.each(["permission", "server"] as const)(
    "uses fresh postcommit MCP %s after AgentSpawned",
    async (change) => {
      const f = await fixture();
      const integrationId = ulid();
      await session.db.insert(accountIntegrations).values({
        id: integrationId,
        accountId: f.scaffold.accountId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "fresh spawn configuration",
        alias: "fresh",
        url: "https://initial.example/mcp",
        authType: "none",
        accessMode: "selected_projects",
      });
      await session.db.insert(accountIntegrationProjects).values({
        accountIntegrationId: integrationId,
        accountId: f.scaffold.accountId,
        projectId: f.scaffold.projectId,
      });
      const queue = liveMcpConfig.queueAgentMcpConfig;
      let prepared = false;
      const spy = vi
        .spyOn(liveMcpConfig, "queueAgentMcpConfig")
        .mockImplementationOnce(async (...args) => {
          const [committed] = await env.readCommitted<{ pid: number | null }>(
            "select pid from agents where id = $1",
            [f.scaffold.coordinator.id],
          );
          expect(committed?.pid).toBe(8765);
          if (change === "permission")
            await session.db
              .delete(accountIntegrationProjects)
              .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId));
          else
            await session.db
              .update(accountIntegrations)
              .set({ url: "https://fresh.example/mcp" })
              .where(eq(accountIntegrations.id, integrationId));
          await queue(...args);
          prepared = true;
        });
      try {
        await handleRuntimeSignal(
          {
            type: "AgentSpawned",
            agentId: String(f.scaffold.coordinator.id),
            executionGeneration: 0,
            spawnIncarnationId: f.spawnIncarnationId,
            streamEpoch: f.streamEpoch,
            stateSequence: 1,
            pid: 8765,
            worktreePath: "/tmp/fresh-mcp",
          },
          receiptContext({
            runtimeId: f.runtimeId,
            connectionId: f.connectionId,
            signalId: crypto.randomUUID(),
            sessionAuthority: f.authority,
          }),
        );
        await drainBackground();
        expect(prepared).toBe(true);
        const [delivery] = await session.db
          .select()
          .from(mcpConfigDeliveries)
          .where(eq(mcpConfigDeliveries.agentId, f.scaffold.coordinator.id));
        expect(delivery?.servers).toEqual(
          change === "permission"
            ? {}
            : {
                fresh: { integrationId, url: "https://fresh.example/mcp" },
              },
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("keeps unchanged ActiveAgents SQL independent of population and isolates changed groups", async () => {
    const samples: {
      size: number;
      changed: number;
      statements: number;
      transactions: number;
      checkouts: number;
    }[] = [];
    const pool = env.pool(20);
    const trace = instrumentPostgresPool(pool);
    setTestDb(withDispatchCollection(drizzle({ client: pool, relations: appRelations })));
    try {
      for (const size of [1, 6, 50]) {
        const f = await fixture("working", false, "running", true, 1234);
        const [loop] = await session.db
          .select()
          .from(agents)
          .where(eq(agents.id, f.scaffold.coordinator.id));
        if (!loop) throw new Error("snapshot loop missing");
        const loops = [loop];
        if (size > 1)
          for (let group = 1; group < 3; group++) {
            const task = await scaffoldTask(session.db, {
              withWorker: false,
              withoutLifecycle: true,
              accountId: f.scaffold.accountId,
              userId: f.scaffold.userId,
              coordinatorState: "working",
              taskSlug: `snapshot-group-${crypto.randomUUID().slice(0, 8)}`,
              withRuntime: { coordinatorRuntimeId: f.runtimeId },
            });
            await session.db
              .update(agents)
              .set({ turnIncarnationId: f.spawnIncarnationId, turnEpoch: f.turnEpoch })
              .where(eq(agents.id, task.coordinator.id));
            await seedAgentLifecycleProjection(session.db, task.coordinator.id);
            const [row] = await session.db
              .select()
              .from(agents)
              .where(eq(agents.id, task.coordinator.id));
            if (!row) throw new Error("snapshot group missing");
            loops.push(row);
          }
        for (let index = loops.length; index < size; index++) {
          const loop = loops[index % loops.length];
          if (!loop) throw new Error("snapshot loop missing");
          const [created] = await session.db
            .insert(agents)
            .values({
              ...loop,
              id: undefined,
              wireName: `snapshot-worker-${String(index)}`,
              lastLifecycleEventId: null,
            })
            .returning();
          if (!created) throw new Error("snapshot worker missing");
          await seedAgentLifecycleProjection(session.db, created.id);
        }
        const current = await session.db
          .select()
          .from(agents)
          .where(eq(agents.runtimeId, f.runtimeId))
          .orderBy(agents.id);
        let sequence = 0;
        for (const changed of size === 1 ? [0] : [0, 1, 3]) {
          const makeSnapshot = (changedCount: number) =>
            activeAgentsSignal(
              current.map((agent, index) => ({
                agentId: String(agent.id),
                state: index < changedCount ? "idle" : "working",
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId: agent.turnIncarnationId ?? undefined,
                turnEpoch: agent.turnEpoch,
                pid: agent.pid ?? undefined,
                worktreePath: agent.worktreePath,
              })),
              f.connectionId,
              { streamEpoch: f.streamEpoch, stateSequenceHighWater: sequence++ },
            );
          const ctx = () =>
            receiptContext({
              runtimeId: f.runtimeId,
              connectionId: f.connectionId,
              sessionAuthority: f.authority,
              isSessionAuthoritative: () => true,
              signalId: crypto.randomUUID(),
            });
          await handleRuntimeSignal(makeSnapshot(0), ctx());
          const snapshot = makeSnapshot(changed);
          trace.start();
          try {
            await handleRuntimeSignal(
              snapshot,
              receiptContext({
                runtimeId: f.runtimeId,
                connectionId: f.connectionId,
                sessionAuthority: f.authority,
                isSessionAuthoritative: () => true,
                signalId: crypto.randomUUID(),
              }),
            );
          } finally {
            trace.stop();
          }
          const counts = driverCounts(trace.queries, trace.checkouts);
          expect(authorityCapCount(trace.queries)).toBe(3);
          expect(taskPauseGuardCounts(trace.queries)).toMatchObject({
            stopBatches: 1,
            ownerBatches: 1,
            stopReads: 0,
          });
          if (changed > 0) {
            for (const prefix of [
              /^\s*WITH\s+"due_work_lock_0"\s+AS/,
              /^\s*WITH\s+"due_work_update_0"\s+AS/,
              /^\s*WITH\s+card_input\s*\(/,
            ])
              expect(trace.queries.filter((query) => prefix.test(query.sql))).toHaveLength(1);
          }
          samples.push({
            size,
            changed,
            statements: counts.total,
            transactions: counts.begin,
            checkouts: trace.checkouts.length,
          });
          console.info(
            "ACTIVE_AGENTS_SLOPE",
            JSON.stringify(samples.at(-1)),
            JSON.stringify(trace.queries.map((query) => query.sql)),
          );
          const rows = await session.db
            .select()
            .from(agents)
            .where(eq(agents.runtimeId, f.runtimeId))
            .orderBy(agents.id);
          expect(rows).toHaveLength(size);
          for (const [index, row] of rows.entries()) {
            expect(row.state).toBe(index < changed ? "idle" : "working");
            expect(row.lastLifecycleEventId).not.toBe(current[index]?.lastLifecycleEventId);
            expect(row.runtimeObservedAt).not.toBeNull();
            await session.db.transaction((tx) =>
              verifyAgentLifecycleProjection(tx, row.taskId, row.id),
            );
          }
        }
      }
      const costs = (size: number, changed: number) => {
        const sample = samples.find((s) => s.size === size && s.changed === changed);
        if (!sample) throw new Error("snapshot cost sample missing");
        return {
          statements: sample.statements,
          transactions: sample.transactions,
          checkouts: sample.checkouts,
        };
      };
      // Observed processes bypass admission, so the snapshot runs no occupancy count.
      // +1 statement: service wakeup upsert in authoritative snapshot readiness.
      expect(costs(1, 0)).toEqual({ statements: 40, transactions: 3, checkouts: 9 });
      expect(costs(6, 1)).toEqual({ statements: 55, transactions: 4, checkouts: 11 });
      // Changed tasks share one batched due-work lock/update pair and one
      // root-final card statement, independent of changed task count.
      expect(costs(6, 3)).toEqual({ statements: 74, transactions: 6, checkouts: 13 });
      expect(costs(6, 0)).toEqual(costs(1, 0));
      expect(costs(50, 0)).toEqual(costs(1, 0));
      for (const changed of [1, 3]) {
        expect(costs(50, changed)).toEqual(costs(6, changed));
      }
      expect(samples.find((s) => s.size === 6 && s.changed === 3)?.statements).toBeGreaterThan(
        samples.find((s) => s.size === 6 && s.changed === 1)?.statements ?? 0,
      );
    } finally {
      trace.stop();
      setTestDb(session.db);
    }
  }, 120_000);

  it("batches paused absent owners without proving an undispatched stop or pausing a reported peer", async () => {
    const pool = env.pool(20);
    const trace = instrumentPostgresPool(pool);
    setTestDb(withDispatchCollection(drizzle({ client: pool, relations: appRelations })));
    try {
      for (const size of [1, 6, 50]) {
        const f = await fixture("working", false, "running", true, 1234);
        const taskId = f.scaffold.taskId;
        const loop = must(
          (
            await session.db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id))
          )[0],
          "paused snapshot owner",
        );
        for (let index = 1; index < size; index++) {
          const created = must(
            (
              await session.db
                .insert(agents)
                .values({
                  ...loop,
                  id: undefined,
                  wireName: `paused-absent-${index}`,
                  lastLifecycleEventId: null,
                })
                .returning()
            )[0],
            "paused snapshot worker",
          );
          await seedAgentLifecycleProjection(session.db, created.id);
        }
        const peer = await scaffoldTask(session.db, {
          withWorker: false,
          withoutLifecycle: true,
          accountId: f.scaffold.accountId,
          userId: f.scaffold.userId,
          coordinatorState: "working",
          taskStatus: "running",
          taskSlug: `unpaused-peer-${crypto.randomUUID().slice(0, 8)}`,
          withRuntime: { coordinatorRuntimeId: f.runtimeId },
        });
        const peerIncarnation = crypto.randomUUID();
        await session.db
          .update(agents)
          .set({
            pid: 6789,
            turnIncarnationId: peerIncarnation,
            turnEpoch: f.turnEpoch,
          })
          .where(eq(agents.id, peer.coordinator.id));
        await seedAgentLifecycleProjection(session.db, peer.coordinator.id);
        const peerBefore = must(
          (await session.db.select().from(agents).where(eq(agents.id, peer.coordinator.id)))[0],
          "unpaused snapshot peer",
        );
        const paused = await pauseTaskExecution(session.db, {
          taskId,
          userId: f.scaffold.userId,
          commandId: `paused-absence:${ulid()}`,
        });
        expect(paused).toMatchObject({ paused: true, affectedTaskIds: [taskId], replayed: false });
        await drainBackground();
        await flushBackgroundWork();
        const state = () =>
          session.db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        const owners = () =>
          session.db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.taskId, taskId))
            .orderBy(taskAgentResumeOwners.id);
        const scopes = () =>
          session.db
            .select()
            .from(taskAgentPauseScopes)
            .where(eq(taskAgentPauseScopes.taskId, taskId))
            .orderBy(taskAgentPauseScopes.resumeOwnerId);
        const stops = () =>
          session.db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "runtime_stop")))
            .orderBy(taskEffects.id);
        const stateBefore = await state();
        expect(stateBefore).toMatchObject([{ pausedBy: f.scaffold.userId }]);
        expect(stateBefore[0]?.pausedAt).toBeInstanceOf(Date);
        const ownersBefore = await owners();
        const scopesBefore = await scopes();
        const stopsBefore = await stops();
        expect(ownersBefore).toHaveLength(size);
        expect(scopesBefore).toHaveLength(size);
        expect(stopsBefore).toHaveLength(size);
        for (const owner of ownersBefore)
          expect(owner).toMatchObject({
            runtimeId: f.runtimeId,
            state: "remembered",
            predecessorExecutionGeneration: 0,
            predecessorSpawnIncarnationId: f.spawnIncarnationId,
            stopProvenAt: null,
            stopProofId: null,
          });
        for (const stop of stopsBefore)
          expect(stop).toMatchObject({
            runtimeId: f.runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: f.spawnIncarnationId,
            dispatchedAt: null,
            state: "pending",
            processAbsentAtSeq: null,
            processAbsentInstanceId: null,
          });
        const before = await session.db
          .select()
          .from(agents)
          .where(eq(agents.taskId, taskId))
          .orderBy(agents.id);
        // A reported peer on the same runtime remains outside this task's pause scope.
        const snapshot = activeAgentsSignal(
          [
            {
              agentId: String(peer.coordinator.id),
              state: "working",
              executionGeneration: 0,
              spawnIncarnationId: peerIncarnation,
              turnEpoch: f.turnEpoch,
              pid: 6789,
              worktreePath: peerBefore.worktreePath,
            },
          ],
          f.connectionId,
          { streamEpoch: f.streamEpoch, stateSequenceHighWater: 1 },
        );
        trace.start();
        try {
          await handleRuntimeSignal(
            snapshot,
            receiptContext({
              runtimeId: f.runtimeId,
              connectionId: f.connectionId,
              sessionAuthority: f.authority,
              isSessionAuthoritative: () => true,
              signalId: crypto.randomUUID(),
            }),
          );
        } finally {
          trace.stop();
        }
        expect(taskPauseGuardCounts(trace.queries)).toMatchObject({
          stopBatches: 1,
          ownerBatches: 1,
          stopReads: 0,
          applicability: 0,
        });
        expect(
          trace.queries.filter((q) =>
            q.sql.trimStart().startsWith("SELECT 1 FROM fork_spawn_attempts"),
          ),
        ).toEqual([]);
        const after = await session.db
          .select()
          .from(agents)
          .where(eq(agents.taskId, taskId))
          .orderBy(agents.id);
        expect(after).toHaveLength(size);
        for (const [index, agent] of after.entries()) {
          expect(agent).toMatchObject({
            state: "unknown",
            pid: null,
            runtimeId: f.runtimeId,
            executionGeneration: 0,
            turnIncarnationId: f.spawnIncarnationId,
          });
          expect(agent.lastLifecycleEventId).not.toBe(before[index]?.lastLifecycleEventId);
          await session.db.transaction((tx) =>
            verifyAgentLifecycleProjection(tx, taskId, agent.id),
          );
        }
        // Snapshot absence without a dispatch-relative cut is observation, not stop proof.
        expect(await owners()).toEqual(ownersBefore);
        expect(await scopes()).toEqual(scopesBefore);
        expect(await stops()).toEqual(stopsBefore);
        expect(await state()).toEqual(stateBefore);
        const peerAfter = must(
          (await session.db.select().from(agents).where(eq(agents.id, peer.coordinator.id)))[0],
          "reported unpaused peer",
        );
        expect(peerAfter).toMatchObject({
          state: "working",
          pid: 6789,
          runtimeId: f.runtimeId,
          executionGeneration: 0,
          turnIncarnationId: peerIncarnation,
          runtimeObservedState: "working",
        });
        expect(peerAfter.runtimeObservedAt).toBeInstanceOf(Date);
        expect(peerAfter.lastLifecycleEventId).not.toBe(peerBefore.lastLifecycleEventId);
        expect(
          await session.db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.agentId, peer.coordinator.id)),
        ).toEqual([]);
        expect(
          await session.db.select().from(taskStates).where(eq(taskStates.taskId, peer.taskId)),
        ).toMatchObject([{ pausedAt: null, pausedBy: null }]);
        await session.db.transaction((tx) =>
          verifyAgentLifecycleProjection(tx, peer.taskId, peer.coordinator.id),
        );
      }
    } finally {
      trace.stop();
      setTestDb(session.db);
    }
  }, 120_000);

  it.each([13, 14])(
    "commits a dirty pre-approval receipt with system-input count %i and replays its exact lifecycle chain",
    async (systemInputCount) => {
      const f = await fixture("working", false, "planning");
      const agentId = f.scaffold.coordinator.id;
      await session.db
        .update(tasks)
        .set({ requirePlanApproval: true })
        .where(eq(tasks.id, f.scaffold.taskId));
      await session.db.update(agents).set({ systemInputCount }).where(eq(agents.id, agentId));
      const [before] = await session.db
        .select({ head: agents.lastLifecycleEventId })
        .from(agents)
        .where(eq(agents.id, agentId));
      const signalId = crypto.randomUUID();
      const signal: RuntimeSignal = {
        uncommittedOnly: true as const,
        type: "WorktreeChanged",
        agentId: String(agentId),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        streamEpoch: f.streamEpoch,
        stateSequence: 1,
        dirty: true,
        changedFiles: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }],
      };
      const context = () =>
        receiptContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          signalId,
          sessionAuthority: f.authority,
        });
      await handleRuntimeSignal(signal, context());
      const snapshot = async () => {
        const [agent] = await env.readCommitted<{
          state: string;
          error_type: string | null;
          system_input_count: number;
          last_lifecycle_event_id: string;
        }>(
          `SELECT state, error_type, system_input_count, last_lifecycle_event_id
             FROM agents WHERE id = $1`,
          [agentId],
        );
        const facts = await env.readCommitted<{
          id: string;
          event_type: string;
          dedupe_key: string | null;
          previous_lifecycle_event_id: string | null;
          payload: { state?: string };
        }>(
          `SELECT id, event_type, dedupe_key, previous_lifecycle_event_id, payload
           FROM events WHERE lifecycle_agent_id = $1 ORDER BY id`,
          [agentId],
        );
        const receipts = await env.readCommitted<{ result: string }>(
          `SELECT result FROM runtime_signal_receipts WHERE runtime_id = $1 AND signal_id = $2`,
          [f.runtimeId, signalId],
        );
        const stops = await env.readCommitted<{ id: string; payload: { purpose?: string } }>(
          `SELECT id, payload FROM task_effects WHERE task_id = $1 AND effect_kind = 'runtime_stop'`,
          [f.scaffold.taskId],
        );
        return { agent, facts, receipts, stops };
      };
      const committed = await snapshot();
      const threshold = systemInputCount === 14;
      expect(committed.agent).toMatchObject({
        system_input_count: systemInputCount + 1,
        state: threshold ? "errored" : "working",
        error_type: threshold ? "nudge_loop" : null,
      });
      expect(committed.receipts).toEqual([{ result: "completed" }]);
      const observations = committed.facts.filter(
        (fact) => fact.dedupe_key === `runtime-signal:${signalId}:agent`,
      );
      expect(observations).toHaveLength(1);
      const observation = must(observations[0], "committed worktree fact");
      expect(observation).toMatchObject({
        event_type: "WorktreeChanged",
        payload: { dirty: true },
      });
      const trips = committed.facts.filter((fact) => fact.dedupe_key?.startsWith("nudge-loop:"));
      expect(trips).toHaveLength(threshold ? 1 : 0);
      if (threshold) {
        const trip = must(trips[0], "circuit-breaker lifecycle fact");
        expect(trip).toMatchObject({
          event_type: "AgentLifecycleStateChanged",
          previous_lifecycle_event_id: before?.head,
          payload: { state: "errored" },
        });
        expect(observation.previous_lifecycle_event_id).toBe(trip.id);
      } else {
        expect(observation.previous_lifecycle_event_id).toBe(before?.head);
      }
      expect(committed.agent?.last_lifecycle_event_id).toBe(observation.id);
      expect(committed.stops).toHaveLength(threshold ? 1 : 0);
      if (threshold) expect(committed.stops[0]?.payload.purpose).toBe("nudge_loop");
      await handleRuntimeSignal(signal, context());
      expect(await snapshot()).toEqual(committed);
    },
  );

  for (const type of ["AgentExited", "AgentSpawned"] as const) {
    it(`does not install accepted spawn evidence after ${type} commits ahead of its owner lock`, async () => {
      const f = await fixture();
      const writer = await env.session("spawn terminal writer");
      const markerWriter = await env.session("spawn accepted marker writer");
      const gate = gateBeforeCommit(writer);
      const { recordAcceptedSpawnReservation } = await import("@/server/engine/spawn-reservation");
      setTestDb(gate.db);
      const common = {
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        streamEpoch: f.streamEpoch,
        stateSequence: 1,
      };
      const processing = handleRuntimeSignal(
        type === "AgentSpawned"
          ? { type, ...common, pid: 4321, worktreePath: "/tmp/reservation" }
          : { type, ...common, exitCode: 0, signal: null, exitReason: "stopped" },
        testSignalContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          signalId: crypto.randomUUID(),
          sessionAuthority: f.authority,
        }),
      );
      let installing: Promise<boolean> | undefined;
      try {
        await gate.entered;
        installing = recordAcceptedSpawnReservation(markerWriter.db, f.authority, {
          taskId: f.scaffold.taskId,
          agentId: f.scaffold.coordinator.id,
          runtimeId: f.runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: f.spawnIncarnationId,
        });
        expect(await env.waitUntilBlocked(markerWriter)).toContain(writer.pid);
        const [before] = await env.readCommitted<{ accepted: string | null }>(
          "SELECT runtime_spawn_accepted_incarnation_id AS accepted FROM agents WHERE id = $1",
          [f.scaffold.coordinator.id],
        );
        expect(before?.accepted).toBeNull();
        gate.release();
        await processing;
        expect(await installing).toBe(false);
        const [after] = await session.db
          .select()
          .from(agents)
          .where(eq(agents.id, f.scaffold.coordinator.id));
        expect(after?.runtimeSpawnAcceptedIncarnationId).toBeNull();
        expect(after?.runtimeSpawnTerminalIncarnationId).toBe(
          type === "AgentExited" ? f.spawnIncarnationId : null,
        );
      } finally {
        gate.release();
        try {
          await Promise.allSettled([processing, installing]);
        } finally {
          setTestDb(session.db);
          await Promise.all([writer.end(), markerWriter.end()]);
        }
      }
    });
  }

  it("clears accepted spawn evidence when same-session exit commits after marker installation", async () => {
    const f = await fixture();
    const { recordAcceptedSpawnReservation } = await import("@/server/engine/spawn-reservation");
    expect(
      await recordAcceptedSpawnReservation(session.db, f.authority, {
        taskId: f.scaffold.taskId,
        agentId: f.scaffold.coordinator.id,
        runtimeId: f.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
      }),
    ).toBe(true);
    await handleRuntimeSignal(
      {
        type: "AgentExited",
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        streamEpoch: f.streamEpoch,
        stateSequence: 1,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      },
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: f.authority,
      }),
    );
    const [agent] = await session.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.scaffold.coordinator.id));
    expect(agent).toMatchObject({
      runtimeSpawnAcceptedIncarnationId: null,
      runtimeSpawnAcceptedConnectionSeq: null,
      runtimeSpawnTerminalIncarnationId: f.spawnIncarnationId,
    });
    expect(
      await recordAcceptedSpawnReservation(session.db, f.authority, {
        taskId: f.scaffold.taskId,
        agentId: f.scaffold.coordinator.id,
        runtimeId: f.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
      }),
    ).toBe(false);
  });

  async function seedCompletedReceiptHistory(
    runtimeId: string,
    prefix: string,
    receiptCount: number,
  ): Promise<void> {
    await session.query(
      `INSERT INTO runtime_signal_receipts (
         runtime_id, signal_id, signal_type, payload_hash, result,
         completed_at, created_at, updated_at
       )
       SELECT $1,
              $2 || lpad(ordinal::text, 8, '0'),
              'AgentMessage',
              repeat('0', 64),
              'completed',
              timestamptz '2026-01-01T00:00:00Z' + ordinal * interval '1 microsecond',
              timestamptz '2026-01-01T00:00:00Z' + ordinal * interval '1 microsecond',
              timestamptz '2026-01-01T00:00:00Z' + ordinal * interval '1 microsecond'
         FROM generate_series(1, $3) AS ordinal`,
      [runtimeId, prefix, receiptCount],
    );
  }

  it("advances a fenced prefix in six statements and ignores another epoch", async () => {
    const f = await fixture();
    const work = await measureSignals(() =>
      advanceRuntimeSignalPrefix(session.db, f.authority, f.streamEpoch, 11),
    );
    expect(work.statements).toHaveLength(6);
    expect(work.statements.filter(isAuthorityLockCap)).toHaveLength(1);
    expect(
      work.statements.filter((query) => query.includes('"runtime_authority_gates"')),
    ).toHaveLength(1);
    await advanceRuntimeSignalPrefix(session.db, f.authority, crypto.randomUUID(), 20);
    const [runtime] = await session.db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, f.runtimeId));
    expect(runtime?.sequence).toBe(11);
  });

  it("locks the exact task before waiting for the card counter on a visible state receipt", async () => {
    const f = await fixture();
    const holder = await env.session("runtime signal counter holder");
    const signalWriter = await env.session("runtime signal ordered writer");
    const taskObserver = await env.session("runtime signal task observer");
    const auditSuffix = crypto.randomUUID().replaceAll("-", "");
    const auditTable = `runtime_card_audit_${auditSuffix}`;
    const auditFunction = `runtime_card_audit_fn_${auditSuffix}`;
    const auditTrigger = `runtime_card_audit_tr_${auditSuffix}`;
    await holder.query(`CREATE TABLE ${auditTable} (old_seq integer, new_seq integer)`);
    await holder.query(
      `CREATE FUNCTION ${auditFunction}() RETURNS trigger AS $$
       BEGIN
         IF NEW.project_id = '${f.scaffold.projectId}' THEN
           INSERT INTO ${auditTable} (old_seq, new_seq) VALUES (OLD.seq, NEW.seq);
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await holder.query(
      `CREATE TRIGGER ${auditTrigger}
       AFTER UPDATE ON project_task_card_counters
       FOR EACH ROW EXECUTE FUNCTION ${auditFunction}()`,
    );
    const baseline = await holder.query<{ seq: string }>(
      "SELECT seq FROM project_task_card_counters WHERE project_id = $1",
      [f.scaffold.projectId],
    );
    expect(baseline).toHaveLength(1);
    const baselineSeq = Number(baseline[0]?.seq);
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '750ms'");
    await holder.query(
      "SELECT seq FROM project_task_card_counters WHERE project_id = $1 FOR UPDATE",
      [f.scaffold.projectId],
    );

    setTestDb(signalWriter.db);
    const processing = handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        turnEpoch: f.turnEpoch,
        streamEpoch: f.streamEpoch,
        stateSequence: 1,
        state: { newState: "idle" },
      },
      receiptContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: f.authority,
      }),
    );

    try {
      expect(await env.waitUntilBlocked(signalWriter)).toContain(holder.pid);
      await taskObserver.query("BEGIN");
      const lockedTask = taskObserver.query<{ id: string }>(
        "SELECT id FROM tasks WHERE id = $1 FOR UPDATE",
        [f.scaffold.taskId],
      );
      expect(await env.waitUntilBlocked(taskObserver)).toContain(signalWriter.pid);
      await holder.query("COMMIT");
      expect((await lockedTask)[0]?.id).toBe(f.scaffold.taskId);
      await taskObserver.query("ROLLBACK");
      await processing;
      const audit = await holder.query<{ old_seq: number; new_seq: number }>(
        `SELECT old_seq, new_seq FROM ${auditTable}`,
      );
      expect(audit).toEqual([
        {
          old_seq: baselineSeq,
          new_seq: baselineSeq + 1,
        },
      ]);
      const current = await holder.query<{ seq: string }>(
        "SELECT seq FROM project_task_card_counters WHERE project_id = $1",
        [f.scaffold.projectId],
      );
      expect(Number(current[0]?.seq)).toBe(baselineSeq + 1);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.query(`DROP TRIGGER IF EXISTS ${auditTrigger} ON project_task_card_counters`);
      await holder.query(`DROP FUNCTION IF EXISTS ${auditFunction}()`);
      await holder.query(`DROP TABLE IF EXISTS ${auditTable}`);
      await taskObserver.query("ROLLBACK").catch(() => undefined);
      await taskObserver.end();
      setTestDb(session.db);
    }
  });

  it("locks the task before the agent for an event-only receipt", async () => {
    const f = await fixture();
    const holder = await env.session("runtime signal task holder");
    const signalWriter = await env.session("runtime signal event writer");
    const signalId = crypto.randomUUID();
    await holder.query("BEGIN");
    await holder.query("SET LOCAL lock_timeout = '750ms'");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);

    setTestDb(signalWriter.db);
    const processing = handleRuntimeSignal(
      {
        type: "AgentMessage",
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        turnEpoch: f.turnEpoch,
        responseId: 1,
        text: "ordered lock proof",
      },
      receiptContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        signalId,
        sessionAuthority: f.authority,
      }),
    );

    try {
      expect(await env.waitUntilBlocked(signalWriter)).toContain(holder.pid);
      const lockedAgent = await holder.query<{ id: number }>(
        "SELECT id FROM agents WHERE id = $1 FOR UPDATE",
        [f.scaffold.coordinator.id],
      );
      expect(lockedAgent[0]?.id).toBe(f.scaffold.coordinator.id);
      await holder.query("COMMIT");
      await processing;
      const [receipt] = await session.db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      expect(receipt).toMatchObject({ signalType: "AgentMessage", result: "completed" });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      setTestDb(session.db);
    }
  });

  it("does not lock an unrelated coordinator for a worker event receipt", async () => {
    const f = await fixture("working", true);
    if (!f.scaffold.worker) throw new Error("worker fixture missing");
    const holder = await env.session("runtime signal coordinator holder");
    const signalWriter = await env.session("runtime signal worker writer");
    const signalId = crypto.randomUUID();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [
      f.scaffold.coordinator.id,
    ]);

    setTestDb(signalWriter.db);
    try {
      const processing = handleRuntimeSignal(
        {
          type: "AgentMessage",
          agentId: String(f.scaffold.worker.id),
          executionGeneration: 0,
          spawnIncarnationId: f.spawnIncarnationId,
          turnEpoch: f.turnEpoch,
          responseId: 1,
          text: "exact worker owner",
        },
        receiptContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          signalId,
          sessionAuthority: f.authority,
        }),
      );
      await Promise.race([
        processing,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error("worker signal waited on coordinator row"));
          }, 2_000);
        }),
      ]);
      await env.assertNotBlocked(signalWriter);
      const [receipt] = await session.db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      expect(receipt).toMatchObject({ signalType: "AgentMessage", result: "completed" });
    } finally {
      await holder.query("ROLLBACK");
      await drainBackground();
      await Promise.all([holder.end(), signalWriter.end()]);
      setTestDb(session.db);
    }
  });

  it("settles SpawnFailed and member removal with Canvas before the authority gate", async () => {
    const f = await fixture("working");
    await session.db
      .update(runtimes)
      .set({ accountId: f.scaffold.accountId, assigneeUserId: f.scaffold.userId })
      .where(eq(runtimes.id, f.runtimeId));
    const [actor] = await session.db
      .insert(users)
      .values({
        id: crypto.randomUUID(),
        name: "removal actor",
        email: `${crypto.randomUUID()}@example.com`,
      })
      .returning();
    if (!actor) throw new Error("Actor insert failed");
    await session.db.insert(members).values({
      id: crypto.randomUUID(),
      organizationId: f.scaffold.accountId,
      userId: actor.id,
      role: "admin",
      createdAt: new Date(),
    });
    await session.db.insert(taskChannels).values({
      id: crypto.randomUUID(),
      taskId: f.scaffold.taskId,
      provider: "slack",
      kind: "dm",
      side: true,
      privacy: "private",
      coordinates: {},
      logicalKey: crypto.randomUUID(),
      ownerUserId: f.scaffold.userId,
    });
    const holder = await env.session("Canvas holder");
    const signalWriter = await env.session("SpawnFailed Canvas waiter");
    const remover = await env.session("member removal Canvas waiter");
    const canvas = makeGate();
    const holding = holder.db.transaction(async (tx) => {
      await lockCanvasTaskInTransaction(tx, f.scaffold.taskId);
      canvas.arrive();
      await canvas.released;
    });
    await canvas.reached;
    setTestDb(signalWriter.db);
    const processing = handleRuntimeSignal(
      {
        type: "SpawnFailed",
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        streamEpoch: f.streamEpoch,
        stateSequence: 1,
        error: "temporary spawn failure",
        errorClass: "transient",
      },
      receiptContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: f.authority,
      }),
    );
    let removal: Promise<{ removed: true }> | undefined;
    try {
      expect(await env.waitUntilBlocked(signalWriter)).toContain(holder.pid);
      const now = new Date();
      removal = appRouter
        .createCaller({
          db: remover.db,
          session: {
            user: actor,
            session: {
              id: crypto.randomUUID(),
              userId: actor.id,
              token: crypto.randomUUID(),
              createdAt: now,
              updatedAt: now,
              expiresAt: new Date(now.getTime() + 60_000),
              activeOrganizationId: f.scaffold.accountId,
            },
          },
        })
        .member.remove({ accountId: f.scaffold.accountId, memberId: f.scaffold.membershipId });
      await env.waitUntilBlocked(remover);
      canvas.release();
      await holding;
      expect((await processing).ack).toBe("completed");
      expect(await removal).toEqual({ removed: true });
      const membership = await session.db
        .select()
        .from(members)
        .where(eq(members.id, f.scaffold.membershipId));
      expect(membership).toEqual([]);
    } finally {
      canvas.release();
      await holding;
      await Promise.allSettled([processing, ...(removal ? [removal] : [])]);
      setTestDb(session.db);
    }
  });

  function agentMessageSignal(f: Awaited<ReturnType<typeof fixture>>, ordinal: number) {
    return {
      type: "AgentMessage" as const,
      agentId: String(f.scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId: f.spawnIncarnationId,
      turnEpoch: f.turnEpoch,
      responseId: ordinal,
      text: `message-${String(ordinal)}`,
    };
  }

  for (const type of ["AgentSpawned", "SpawnFailed", "AgentStateChanged", "AgentExited"] as const) {
    it(`lets newer ${type} commit while a paused lower sequence is acknowledged having applied nothing`, async () => {
      const f = await fixture(
        type === "SpawnFailed" || type === "AgentExited" ? "working" : "unknown",
      );
      const lowSignalId = crypto.randomUUID();
      const highSignalId = crypto.randomUUID();
      const common = {
        streamEpoch: f.streamEpoch,
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
      };
      const low =
        type === "AgentSpawned"
          ? ({ type, ...common, stateSequence: 1, pid: 111, worktreePath: "/tmp/low" } as const)
          : type === "SpawnFailed"
            ? ({ type, ...common, stateSequence: 1, error: "low failure" } as const)
            : type === "AgentStateChanged"
              ? ({
                  type,
                  ...common,
                  stateSequence: 1,
                  turnEpoch: f.turnEpoch,
                  pid: 1234,
                  state: { newState: "idle" },
                } as const)
              : ({
                  type,
                  ...common,
                  stateSequence: 1,
                  exitCode: 1,
                  signal: null,
                  exitReason: "stopped" as const,
                } as const);
      const high =
        type === "AgentSpawned"
          ? ({ type, ...common, stateSequence: 2, pid: 222, worktreePath: "/tmp/high" } as const)
          : type === "SpawnFailed"
            ? ({ type, ...common, stateSequence: 2, error: "high failure" } as const)
            : type === "AgentStateChanged"
              ? ({
                  type,
                  ...common,
                  stateSequence: 2,
                  turnEpoch: f.turnEpoch,
                  state: { newState: "memory_update" },
                } as const)
              : ({
                  type,
                  ...common,
                  stateSequence: 2,
                  exitCode: 2,
                  signal: null,
                  exitReason: "stopped" as const,
                } as const);
      const ctx = (signalId: string) =>
        receiptContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          signalId,
          sessionAuthority: f.authority,
          isSessionAuthoritative: () => true,
        });

      const gate = makeGate();
      // The gate helper is backend-agnostic at runtime but retains its PGlite
      // fixture type because most callers are unit tests.
      /* eslint-disable @typescript-eslint/no-restricted-types */
      const paused = pauseBeforeFirstTransaction(
        session.db as unknown as TestDb,
        gate,
      ) as unknown as AppDb;
      /* eslint-enable @typescript-eslint/no-restricted-types */
      setTestDb(paused);
      const lowRun = handleRuntimeSignal(low, ctx(lowSignalId));
      await gate.reached;
      await handleRuntimeSignal(high, ctx(highSignalId));
      // A snapshot covering both frames is accepted before the old frame is
      // admitted: only the snapshot floor makes a lower sequence obsolete.
      await setRuntimeStateStream(session.db, f.runtimeId, { sequence: 2 });
      gate.release();
      await lowRun;
      setTestDb(session.db);

      const [runtime] = await session.db
        .select({
          ...getColumns(runtimes),
          epoch: runtimeStateStreamCursors.epoch,
          sequence: runtimeStateStreamCursors.sequence,
        })
        .from(runtimes)
        .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
        .where(eq(runtimes.id, f.runtimeId));
      const receipts = await session.db
        .select()
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.runtimeId, f.runtimeId));
      const highReceipt = receipts.find(({ signalId }) => signalId === highSignalId);
      const lowReceipt = receipts.find(({ signalId }) => signalId === lowSignalId);
      const lifecycleEventType =
        type === "AgentSpawned"
          ? "AgentLifecycleSpawned"
          : type === "SpawnFailed"
            ? "AgentLifecycleSpawnFailed"
            : type === "AgentStateChanged"
              ? "AgentLifecycleStateChanged"
              : "AgentLifecycleExited";
      const signalDedupeKeys = [
        `runtime-signal:${lowSignalId}:agent`,
        `runtime-signal:${highSignalId}:agent`,
      ];
      const signalEvents = await session.db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, f.scaffold.taskId),
            eq(events.eventType, lifecycleEventType),
            inArray(events.dedupeKey, signalDedupeKeys),
          ),
        );
      const highEvent = signalEvents.find(
        ({ dedupeKey }) => dedupeKey === `runtime-signal:${highSignalId}:agent`,
      );
      const lowEvent = signalEvents.find(
        ({ dedupeKey }) => dedupeKey === `runtime-signal:${lowSignalId}:agent`,
      );
      const [agent] = await session.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.scaffold.coordinator.id));

      expect(runtime?.sequence).toBe(2);
      // Both frames carry a receipt and an immutable lifecycle fact. The high
      // fact applies. The low fact remains in the chain as explicitly obsolete.
      //
      // The lower frame is acknowledged deliberately. Its sequence sits at or
      // below a snapshot floor that only moves forward within an epoch, so no
      // redelivery of it can ever apply. Its completed receipt releases the outbox while its
      // immutable lifecycle fact records why it made no projection change.
      expect([...receipts.map(({ signalId }) => signalId)].sort()).toEqual(
        [lowSignalId, highSignalId].sort(),
      );
      expect(highReceipt).toMatchObject({
        signalId: highSignalId,
        signalType: type,
        stateSequence: 2,
        result: "completed",
      });
      expect(lowReceipt).toMatchObject({
        signalId: lowSignalId,
        signalType: type,
        stateSequence: 1,
        result: "completed",
      });
      expect(signalEvents).toHaveLength(2);
      expect(highEvent?.payload).toMatchObject(
        type === "AgentSpawned"
          ? { pid: 222 }
          : type === "SpawnFailed"
            ? { error: "high failure" }
            : type === "AgentStateChanged"
              ? { state: "dreaming" }
              : { exitCode: 2 },
      );
      expect(highEvent?.payload).not.toHaveProperty("streamObsoleteReason");
      expect(highEvent).toMatchObject({
        dedupeKey: `runtime-signal:${highSignalId}:agent`,
        lifecycleSubjectKind: "agent",
        lifecycleAgentId: f.scaffold.coordinator.id,
      });
      expect(lowEvent).toMatchObject({
        dedupeKey: `runtime-signal:${lowSignalId}:agent`,
        lifecycleSubjectKind: "agent",
        lifecycleAgentId: f.scaffold.coordinator.id,
        previousLifecycleEventId: highEvent?.id,
      });
      expect(lowEvent?.payload).toMatchObject(
        type === "AgentSpawned"
          ? { pid: 111, streamObsoleteReason: "sequence_superseded" }
          : type === "SpawnFailed"
            ? { error: "low failure", streamObsoleteReason: "sequence_superseded" }
            : type === "AgentStateChanged"
              ? { state: "idle", streamObsoleteReason: "sequence_superseded" }
              : { exitCode: 1, streamObsoleteReason: "sequence_superseded" },
      );
      expect(agent?.lastLifecycleEventId).toBe(lowEvent?.id);
      if (type === "AgentSpawned")
        expect(agent).toMatchObject({ pid: 222, worktreePath: "/tmp/high" });
      if (type === "SpawnFailed") expect(agent?.state).toBe("errored");
      if (type === "AgentStateChanged") expect(agent?.state).toBe("dreaming");
      if (type === "AgentExited") expect(agent?.state).toBe("unknown");
    }, 60_000);
  }

  it("keeps a sample from the exact process that is stopping for a task pause", async () => {
    const f = await fixture("working", false, "running", false, 1234);
    const taskId = f.scaffold.taskId;
    const agentId = f.scaffold.coordinator.id;
    expect(
      await pauseTaskExecution(session.db, {
        taskId,
        userId: f.scaffold.userId,
        commandId: `pause-with-sample:${ulid()}`,
      }),
    ).toMatchObject({ paused: true });
    const signalId = crypto.randomUUID();
    const signal = {
      type: "AgentStateChanged",
      streamEpoch: f.streamEpoch,
      stateSequence: 1,
      agentId: String(agentId),
      executionGeneration: 0,
      spawnIncarnationId: f.spawnIncarnationId,
      turnEpoch: f.turnEpoch,
      state: { newState: "working" },
      rssBytes: 512,
      cpuPercent: 0,
    } as const;
    expect(
      await handleRuntimeSignal(
        signal,
        receiptContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          signalId,
          sessionAuthority: f.authority,
          isSessionAuthoritative: () => true,
        }),
      ),
    ).toMatchObject({ ack: "completed" });
    const [row] = await session.db.select().from(agents).where(eq(agents.id, agentId));
    expect(row).toMatchObject({
      pid: 1234,
      resourceUsage: { rssBytes: 512, cpuPercent: 0 },
      runtimeStreamSequence: 1,
    });
    const [fact] = await session.db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, taskId), eq(events.dedupeKey, `runtime-signal:${signalId}:agent`)),
      );
    expect(fact?.eventType).toBe("AgentLifecycleStateChanged");
    const presentation = await session.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "AgentStateChanged")));
    expect(presentation).toHaveLength(0);
  });

  it("parks a replay behind in-flight nonordered work and commits transcript, usage, and completion once", async () => {
    const f = await fixture();
    const signalId = crypto.randomUUID();
    const signal = {
      type: "SubagentMessage" as const,
      agentId: String(f.scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId: f.spawnIncarnationId,
      turnEpoch: f.turnEpoch,
      subagentId: "concurrent-subagent",
      agentType: "Explore",
      description: "one durable output",
      tokenUsage: {
        inputTokens: 17,
        outputTokens: 9,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };
    const ctx = receiptContext({
      runtimeId: f.runtimeId,
      connectionId: f.connectionId,
      signalId,
      sessionAuthority: f.authority,
      isSessionAuthoritative: () => true,
    });
    const gate = gateBeforeCommit(session);
    setTestDb(gate.db);
    const first = handleRuntimeSignal(signal, ctx);
    await gate.entered;
    const duplicateSession = await env.session("folded duplicate");
    setTestDb(duplicateSession.db);
    let replaySettled = false;
    const replay = handleRuntimeSignal(signal, ctx).finally(() => {
      replaySettled = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(replaySettled).toBe(false);
      const visible = await env.readCommitted(
        `SELECT result FROM runtime_signal_receipts WHERE runtime_id = $1 AND signal_id = $2`,
        [f.runtimeId, signalId],
      );
      expect(visible).toEqual([]);
      const transcript = await env.readCommitted(
        `SELECT id FROM events WHERE task_id = $1 AND event_type = 'SubagentMessage'`,
        [f.scaffold.taskId],
      );
      expect(transcript).toHaveLength(0);
    } finally {
      gate.release();
    }
    await Promise.all([first, replay]);
    setTestDb(session.db);
    const [receipt] = await session.db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    const transcript = await session.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "SubagentMessage")));
    const [agent] = await session.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.scaffold.coordinator.id));
    expect(receipt?.result).toBe("completed");
    expect(transcript).toHaveLength(1);
    expect(agent?.tokenUsage?.subagent).toMatchObject({
      inputTokens: 17,
      outputTokens: 9,
      runs: 1,
    });
  }, 60_000);

  it("reclaims an expired nonordered lease after a crashed owner and fences the late owner", async () => {
    const f = await fixture();
    const signalId = crypto.randomUUID();
    const signal = {
      type: "SubagentMessage" as const,
      agentId: String(f.scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId: f.spawnIncarnationId,
      turnEpoch: f.turnEpoch,
      subagentId: "crash-subagent",
      agentType: "Explore",
      description: "recovered output",
      tokenUsage: {
        inputTokens: 19,
        outputTokens: 11,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };
    const ctx = receiptContext({
      runtimeId: f.runtimeId,
      connectionId: f.connectionId,
      signalId,
      sessionAuthority: f.authority,
      isSessionAuthoritative: () => true,
    });
    const oldToken = crypto.randomUUID();
    await session.db.insert(runtimeSignalReceipts).values({
      runtimeId: f.runtimeId,
      signalId,
      ...runtimeSignalReceiptIdentity(signal),
      result: "leased",
      leaseToken: oldToken,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    let settled = false;
    const replay = handleRuntimeSignal(signal, ctx).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    await session.db
      .update(runtimeSignalReceipts)
      .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    await replay;
    const lateOwner = await session.db
      .update(runtimeSignalReceipts)
      .set({ result: "completed" })
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
          eq(runtimeSignalReceipts.result, "leased"),
          eq(runtimeSignalReceipts.leaseToken, oldToken),
        ),
      )
      .returning();
    expect(lateOwner).toEqual([]);

    const [receipt] = await session.db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    const transcript = await session.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "SubagentMessage")));
    const [agent] = await session.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.scaffold.coordinator.id));
    expect(receipt?.result).toBe("completed");
    expect(transcript).toHaveLength(1);
    expect(agent?.tokenUsage?.subagent).toMatchObject({
      inputTokens: 19,
      outputTokens: 11,
      runs: 1,
    });
  }, 60_000);

  it("serializes concurrent same-id payload collisions and commits exactly one envelope", async () => {
    const f = await fixture();
    const signalId = crypto.randomUUID();
    const base = {
      type: "SubagentMessage" as const,
      agentId: String(f.scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId: f.spawnIncarnationId,
      turnEpoch: f.turnEpoch,
      subagentId: "collision",
      agentType: "Explore",
    };
    const ctx = receiptContext({
      runtimeId: f.runtimeId,
      connectionId: f.connectionId,
      signalId,
      sessionAuthority: f.authority,
      isSessionAuthoritative: () => true,
    });

    const outcomes = await Promise.allSettled([
      handleRuntimeSignal({ ...base, description: "left" }, ctx),
      handleRuntimeSignal({ ...base, description: "right" }, ctx),
    ]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const [rejected] = outcomes.filter(({ status }) => status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status !== "rejected") throw new Error("expected one identity collision");
    expect(rejected.reason).toBeInstanceOf(RuntimeSignalReceiptIdentityConflictError);
    expect(
      await session.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "SubagentMessage"))),
    ).toHaveLength(1);
  }, 60_000);

  it("rolls back folded receipt and handler work when completion crashes, then replays", async () => {
    const f = await fixture();
    const signalId = crypto.randomUUID();
    const signal = {
      type: "SubagentMessage" as const,
      agentId: String(f.scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId: f.spawnIncarnationId,
      turnEpoch: f.turnEpoch,
      subagentId: "rollback-subagent",
      agentType: "Explore",
      description: "transactional output",
      tokenUsage: {
        inputTokens: 23,
        outputTokens: 12,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };
    const ctx = receiptContext({
      runtimeId: f.runtimeId,
      connectionId: f.connectionId,
      signalId,
      sessionAuthority: f.authority,
      isSessionAuthoritative: () => true,
    });
    await session.db.execute(
      sql.raw(`
      CREATE FUNCTION fail_runtime_receipt_completion() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.result = 'completed' THEN
          RAISE EXCEPTION 'simulated receipt completion crash';
        END IF;
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER fail_runtime_receipt_completion
      BEFORE UPDATE ON runtime_signal_receipts
      FOR EACH ROW EXECUTE FUNCTION fail_runtime_receipt_completion();
    `),
    );
    await expect(handleRuntimeSignal(signal, ctx)).rejects.toThrow(/runtime_signal_receipts/);
    const [afterCrash] = await session.db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    expect(afterCrash).toBeUndefined();
    expect(
      await session.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "SubagentMessage"))),
    ).toHaveLength(0);
    const [agentAfterCrash] = await session.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.scaffold.coordinator.id));
    expect(agentAfterCrash?.tokenUsage?.subagent).toBeUndefined();

    await session.db.execute(
      sql.raw(`
      DROP TRIGGER fail_runtime_receipt_completion ON runtime_signal_receipts;
      DROP FUNCTION fail_runtime_receipt_completion();
    `),
    );
    await handleRuntimeSignal(signal, ctx);
    const [completed] = await session.db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    const transcript = await session.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "SubagentMessage")));
    const [agent] = await session.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.scaffold.coordinator.id));
    expect(completed?.result).toBe("completed");
    expect(transcript).toHaveLength(1);
    expect(agent?.tokenUsage?.subagent).toMatchObject({
      inputTokens: 23,
      outputTokens: 12,
      runs: 1,
    });
  }, 60_000);

  async function receiptWork() {
    // Force the writing backend's counters out before the next command barrier.
    // The independent autocommit reader gets a fresh cumulative statistics snapshot.
    await session.query("SELECT pg_stat_force_next_flush()");
    await session.query("SELECT 1");
    const [work] = await env.readCommitted<{
      sequential: number;
      indexed: number;
      heap: number;
      indexes: Record<string, number>;
    }>(`SELECT
      (SELECT seq_tup_read::int FROM pg_stat_user_tables WHERE relname = 'runtime_signal_receipts') AS sequential,
      (SELECT coalesce(sum(idx_tup_read), 0)::int FROM pg_stat_user_indexes WHERE relname = 'runtime_signal_receipts') AS indexed,
      (SELECT idx_tup_fetch::int FROM pg_stat_user_tables WHERE relname = 'runtime_signal_receipts') AS heap,
      (SELECT jsonb_object_agg(indexrelname, idx_tup_read) FROM pg_stat_user_indexes WHERE relname = 'runtime_signal_receipts') AS indexes`);
    if (!work) throw new Error("Receipt scan statistics missing");
    return work;
  }

  /** Oldest-first batch from the retention index, deleted by tuple id. */
  function expectBoundedSweepPlan(root: PlanNode): void {
    expectBoundedScans(root, ["runtime_signal_receipts"], 257);
    const scans = nodes(root).filter(
      (node) =>
        node["Relation Name"] === "runtime_signal_receipts" && node["Node Type"].includes("Scan"),
    );
    expect(scans.map((node) => [node["Node Type"], node["Index Name"] ?? null])).toEqual([
      ["Index Scan", "runtime_signal_receipts_completed_retention_idx"],
      ["Tid Scan", null],
    ]);
    expect(nodes(root).some((node) => node["Node Type"].includes("Sort"))).toBe(false);
  }

  async function measureSignals<T>(run: () => Promise<T>, keep: PostgresSession[] = []) {
    // Earlier tests' idle backends may flush receipt reads into this window.
    await env.retireBackends([session, ...keep]);
    const before = await receiptWork();
    statements = [];
    measuring = true;
    try {
      await run();
    } finally {
      measuring = false;
    }
    const after = await receiptWork();
    return {
      statements: [...statements],
      sequential: after.sequential - before.sequential,
      indexed: after.indexed - before.indexed,
      heap: after.heap - before.heap,
      indexes: Object.fromEntries(
        Object.entries(after.indexes).map(([name, reads]) => [
          name,
          reads - (before.indexes[name] ?? 0),
        ]),
      ),
    };
  }

  it("replays queued work at startup", async () => {
    const f = await fixture("working", false, "running", false, 1234, ulid());
    const pool = env.pool(8);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const key = `rt_${ulid()}`;
    const { runtimeId, streamEpoch, spawnIncarnationId, turnEpoch } = f;
    const { taskId, coordinator } = f.scaffold;
    const { accountId, coordinatorRoleId } = f.scaffold;
    // Simulate deployment-wide first admission in this shared test database.
    await db.update(runtimes).set({ connectedAt: null });
    const [retiring] = await db
      .update(accountKeys)
      .set({ status: "retiring", resealDueAt: null })
      .where(eq(accountKeys.accountId, accountId))
      .returning();
    const kid = must(retiring, "retiring key").id;
    await db
      .update(runtimes)
      .set({ apiKeyHash: hashApiKey(key) })
      .where(eq(runtimes.id, runtimeId));
    await db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId,
      targetAgentId: coordinator.id,
      payload: "held input",
      kind: "review_notice",
    });
    const retained = async () => ({
      agent: await db.select().from(agents).where(eq(agents.id, coordinator.id)),
      task: await db.select().from(tasks).where(eq(tasks.id, taskId)),
      input: await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, taskId)),
      events: await db.select().from(events).where(eq(events.taskId, taskId)).orderBy(events.id),
      cursor: await db
        .select()
        .from(runtimeStateStreamCursors)
        .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId)),
      receipts: await db
        .select()
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.runtimeId, runtimeId)),
      rejections: await db
        .select()
        .from(runtimeSignalRejections)
        .where(eq(runtimeSignalRejections.runtimeId, runtimeId)),
    });
    const before = await retained();
    expect(before.rejections).toEqual([]);
    const identity = {
      agentId: String(coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch,
    };
    const invalid = { ...signalEnvelope({ type: "SubagentMessage", ...identity }), ordinal: 11 };
    const queued = signalEnvelope({
      type: "AgentStateChanged",
      ...identity,
      streamEpoch,
      stateSequence: 9,
      state: { newState: "idle" },
    });
    setTestDb(db);
    try {
      const server = await startRuntimeWsTestServer();
      const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
      const commands: string[] = [];
      const acks: string[] = [];
      const rejects: string[] = [];
      ws.on("message", (raw) => {
        const frame = JSON.parse(
          Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Buffer.from(raw as ArrayBuffer).toString("utf8"),
        ) as { kind?: string; commandId?: string };
        const ack = signalAckSchema.safeParse(frame);
        if (ack.success) acks.push(ack.data.signalId);
        const rejected = signalRejectSchema.safeParse(frame);
        if (rejected.success) rejects.push(rejected.data.signalId);
        const command = controlPlaneToRuntimeMessageSchema.safeParse(frame);
        if (command.success) commands.push(command.data.command.type);
        if (frame.kind === "command")
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.commandId,
              accepted: true,
            }),
          );
      });
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        const connectionId = crypto.randomUUID();
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "Handshake",
              store: { encrypted: true, tokenKid: kid },
              runtimeId,
              apiKey: key,
              connectionId,
              instanceId: TEST_RUNTIME_INSTANCE_ID,
              version: "test",
              capabilities: [],
              availableAdapters: [
                { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
              ],
            }),
          ),
        );
        await ws.waitForAdmission();
        ws.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal([{ ...identity, state: "working", pid: 1234 }], connectionId, {
                streamEpoch,
                stateSequenceHighWater: 8,
              }),
            ),
          ),
        );
        await socketCheckpoint(ws);
        await server.settle();
        ws.send(JSON.stringify(queued));
        ws.send(JSON.stringify(invalid));
        await socketCheckpoint(ws);
        await server.settle();
        const [current] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        expect(current).toMatchObject({
          activeConnectionId: connectionId,
          storeKeyKid: kid,
          storeEncrypted: true,
        });
        expect(current?.connectedAt).toEqual(expect.any(Date));
        const [keyState] = await db.select().from(accountKeys).where(eq(accountKeys.id, kid));
        expect(keyState?.resealDueAt).toEqual(expect.any(Date));
        const [role] = await db.select().from(roles).where(eq(roles.id, coordinatorRoleId));
        expect(role?.agent.model).toBe("opus");
        expect(acks).toContain(queued.signalId);
        expect(rejects).toContain(invalid.signalId);
        expect(commands.filter((c) => c === "SendInput")).toHaveLength(1);
        const replayed = await retained();
        expect(replayed.cursor[0]?.sequence).toBe(9);
        expect(replayed.rejections).toMatchObject([
          { runtimeId, signalId: invalid.signalId, rejectionCount: 1 },
        ]);
      } finally {
        ws.terminate();
        await server.close();
      }
    } finally {
      vi.unstubAllEnvs();
      setTestDb(session.db);
      await pool.end();
    }
  }, 60_000);

  it("withholds the socket ACK when receipt finalization rolls back", async () => {
    const f = await fixture("working", false, "running", false, 1234, ulid());
    const pool = env.pool(8);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const key = `rt_${ulid()}`;
    await session.db
      .update(runtimes)
      .set({ apiKeyHash: hashApiKey(key) })
      .where(eq(runtimes.id, f.runtimeId));
    const failed = Promise.withResolvers<undefined>();
    const snapshotDone = Promise.withResolvers<undefined>();
    const server = await startRuntimeWsTestServer({
      wrapSignal: async (signal, run) => {
        try {
          return await run();
        } finally {
          if (signal.type === "SubagentMessage") failed.resolve(undefined);
        }
      },
      afterSignal: (signal) => {
        if (signal.type === "ActiveAgents") snapshotDone.resolve(undefined);
      },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const acks = new Set<string>();
    ws.on("message", (raw) => {
      const ack = signalAckSchema.safeParse(
        JSON.parse(
          Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Buffer.from(raw as ArrayBuffer).toString("utf8"),
        ),
      );
      if (ack.success) acks.add(ack.data.signalId);
      const command = controlPlaneToRuntimeMessageSchema.safeParse(
        JSON.parse(
          Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Buffer.from(raw as ArrayBuffer).toString("utf8"),
        ),
      );
      if (command.success)
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: command.data.commandId,
            accepted: true,
          }),
        );
    });
    setTestDb(db);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const connectionId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId: f.runtimeId,
            apiKey: key,
            connectionId,
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            capabilities: [],
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
          }),
        ),
      );
      await ws.waitForAdmission();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(f.scaffold.coordinator.id),
                  state: "working",
                  executionGeneration: 0,
                  spawnIncarnationId: f.spawnIncarnationId,
                  turnEpoch: f.turnEpoch,
                  pid: 1234,
                },
              ],
              connectionId,
              { streamEpoch: f.streamEpoch, stateSequenceHighWater: 0 },
            ),
          ),
        ),
      );
      await snapshotDone.promise;
      await server.settle();
      await session.query(`
        CREATE FUNCTION reject_final_retention() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected receipt finalization failure'; END $$;
        CREATE TRIGGER reject_final_retention BEFORE INSERT OR UPDATE ON runtime_signal_receipt_retention
        FOR EACH ROW EXECUTE FUNCTION reject_final_retention();
      `);
      const signalId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            {
              type: "SubagentMessage",
              agentId: String(f.scaffold.coordinator.id),
              executionGeneration: 0,
              spawnIncarnationId: f.spawnIncarnationId,
              turnEpoch: f.turnEpoch,
              subagentId: "failed-finalizer",
              agentType: "Explore",
              description: "must roll back",
            },
            signalId,
          ),
        ),
      );
      await failed.promise;
      await socketCheckpoint(ws);
      await server.settle();
      expect(acks.has(signalId)).toBe(false);
      expect(
        await session.db
          .select()
          .from(runtimeSignalReceipts)
          .where(
            and(
              eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
              eq(runtimeSignalReceipts.signalId, signalId),
            ),
          ),
      ).toEqual([]);
      expect(
        await session.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "SubagentMessage")),
          ),
      ).toEqual([]);
      expect(
        await session.db
          .select()
          .from(runtimeSignalReceiptRetention)
          .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId)),
      ).toEqual([]);
    } finally {
      await session.query(
        "DROP TRIGGER IF EXISTS reject_final_retention ON runtime_signal_receipt_retention; DROP FUNCTION IF EXISTS reject_final_retention()",
      );
      ws.terminate();
      await server.close();
      resetRuntimeConnectionsForTests();
      setTestDb(session.db);
    }
  }, 60_000);

  it("loads toolchains once per capable ready session, with no sync SQL on a replay", async () => {
    const { runtimeId, apiKey } = await createTestRuntime(session.db, {
      accountId: crypto.randomUUID(),
    });
    const pool = env.pool(8);
    const trace = instrumentPostgresPool(pool, { label: sqlPhaseLabel });
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const label = "toolchains-sync";
    const original = toolchainsSync.sendConfigureToolchains;
    const sync = vi
      .spyOn(toolchainsSync, "sendConfigureToolchains")
      .mockImplementation((...args) =>
        inSqlPhase(label, () => original(...args), { absolute: true }),
      );
    setTestDb(db);
    const server = await startRuntimeWsTestServer();
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    const dispatched: string[] = [];
    ws.on("message", (raw: Buffer) => {
      const frame = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!frame.success || frame.data.command.type !== "ConfigureToolchains") return;
      const { commandId } = frame.data;
      dispatched.push(commandId);
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId,
          accepted: true,
          result: { outcome: "alreadyApplied" },
        }),
      );
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const connectionId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId,
            apiKey,
            connectionId,
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            capabilities: [TOOLCHAINS_CAPABILITY],
            availableAdapters: [],
          }),
        ),
      );
      await ws.waitForAdmission();
      const snapshot = activeAgentsSignal([], connectionId);
      const syncQueries = () => trace.queries.filter((query) => query.label === label);
      const syncCheckouts = () => trace.checkouts.filter((checkout) => checkout.label === label);

      trace.start();
      ws.send(JSON.stringify(signalEnvelope(snapshot)));
      await server.settle();
      expect(sync).toHaveBeenCalledOnce();
      await sync.mock.results[0]?.value;
      expect(dispatched).toHaveLength(1);
      const queries = syncQueries();
      const read = queries.filter((query) => query.transaction === queries[0]?.transaction);
      expect(read[0]?.sql).toMatch(/begin.*repeatable read.*read only/i);
      expect(read.map((query) => query.sql)).toEqual([
        expect.stringMatching(/^begin/i),
        expect.stringContaining("set_config('statement_timeout'"),
        expect.stringContaining('from "runtime_toolchains"'),
        expect.stringContaining('from "agents"'),
        expect.stringMatching(/^commit/i),
      ]);
      const readCommit = read.at(-1);
      if (readCommit?.kind !== "commit") throw new Error("Missing configuration read commit");
      const checkouts = syncCheckouts();
      expect(
        sqlCounts(
          read,
          checkouts.filter((checkout) => checkout.issuedAt < readCommit.issuedAt),
        ),
      ).toMatchObject({ statements: 5, transactions: 1, commits: 1, checkouts: 1 });

      // The command also takes the durable session dispatch fence before writing to the socket.
      const dispatch = queries.slice(read.length);
      expect(dispatch.map((query) => query.sql).join("\n")).toContain('"runtime_authority_gates"');
      expect(dispatch.map((query) => query.sql).join("\n")).toContain('"active_connection_seq"');
      expect(
        sqlCounts(
          dispatch,
          checkouts.filter((checkout) => checkout.issuedAt >= readCommit.issuedAt),
        ),
      ).toMatchObject({ statements: 5, transactions: 1, commits: 1, checkouts: 1 });

      trace.start();
      ws.send(JSON.stringify(signalEnvelope(snapshot)));
      await server.settle();
      expect(sync).toHaveBeenCalledOnce();
      expect(dispatched).toHaveLength(1);
      expect(syncQueries()).toHaveLength(0);
      expect(syncCheckouts()).toHaveLength(0);
    } finally {
      ws.terminate();
      await server.close();
      trace.restore();
      sync.mockRestore();
      resetRuntimeConnectionsForTests();
      setTestDb(session.db);
    }
  });

  it("retries ActiveAgents readiness after a committed snapshot meets a runtimes-row holder", async () => {
    const f = await fixture("working", false, "running", false, 1234, ulid());
    const pool = env.pool(8);
    const observed = await observeShortLockTimeout(pool);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const key = `rt_${ulid()}`;
    await session.db
      .update(runtimes)
      .set({ apiKeyHash: hashApiKey(key) })
      .where(eq(runtimes.id, f.runtimeId));
    const holder = await env.session("post-snapshot readiness holder");
    const completed = new Set<string>();
    const audit = await installAgentErrorAudit(
      session,
      f.scaffold.taskId,
      f.scaffold.coordinator.id,
    );
    const readiness = runtimeHandshake.markReconciledRuntimeReady;
    const boundary = vi
      .spyOn(runtimeHandshake, "markReconciledRuntimeReady")
      .mockImplementationOnce(async (...args) => {
        // This seam follows commitSnapshot, so the holder cannot block snapshot admission itself.
        const cursor = await session.db
          .select()
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, f.runtimeId));
        expect(cursor[0]?.sequence).toBe(1);
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE", [f.runtimeId]);
        return readiness(...args);
      });
    setTestDb(db);
    const server = await startRuntimeWsTestServer({
      afterSignal: (_signal, ctx) => {
        completed.add(ctx.signalId);
      },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const connectionId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId: f.runtimeId,
            apiKey: key,
            connectionId,
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            capabilities: [],
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
          }),
        ),
      );
      await ws.waitForAdmission();
      const snapshotId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(f.scaffold.coordinator.id),
                  executionGeneration: 0,
                  spawnIncarnationId: f.spawnIncarnationId,
                  turnEpoch: f.turnEpoch,
                  state: "working",
                  pid: 1234,
                },
              ],
              connectionId,
              { streamEpoch: f.streamEpoch, stateSequenceHighWater: 1 },
            ),
            snapshotId,
          ),
        ),
      );
      await waitFor(
        () => observed.timeouts().some((query) => query.sql.includes('"worktree_sweep_due_at"')),
        { message: "readiness UPDATE never encountered query-end 55P03" },
      );
      expect(boundary).toHaveBeenCalledOnce();
      expect(completed.has(snapshotId)).toBe(false);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(localReadySessions().some((ready) => ready.connectionId === connectionId)).toBe(false);
      const [snapshotCommitted] = await session.db
        .select()
        .from(runtimeStateStreamCursors)
        .where(eq(runtimeStateStreamCursors.runtimeId, f.runtimeId));
      expect(snapshotCommitted?.sequence).toBe(1);
      await audit.assertClean(env);
      await holder.query("ROLLBACK");
      await waitFor(() => completed.has(snapshotId), {
        message: "readiness did not retry on its original socket",
      });
      await ws.waitForReady();
      await server.settle();
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(
        localReadySessions().filter((ready) => ready.connectionId === connectionId),
      ).toHaveLength(1);
      expect(
        await session.db
          .select({ id: events.id })
          .from(events)
          .where(
            and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "RuntimeDisconnected")),
          ),
      ).toEqual([]);
      await audit.assertClean(env);
    } finally {
      boundary.mockRestore();
      await holder.query("ROLLBACK");
      ws.terminate();
      await server.close();
      resetRuntimeConnectionsForTests();
      setTestDb(session.db);
      await observed.restore();
      await audit.drop();
      await holder.end();
    }
  }, 30_000);

  it("retries a fenced RuntimeDraining lock timeout in place before its ordered follower", async () => {
    const f = await fixture("working", false, "running", false, 1234, ulid());
    const pool = env.pool(8);
    const observed = await observeShortLockTimeout(pool);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const key = `rt_${ulid()}`;
    await session.db
      .update(runtimes)
      .set({ apiKeyHash: hashApiKey(key) })
      .where(eq(runtimes.id, f.runtimeId));
    const started: string[] = [];
    const completed = new Set<string>();
    const holder = await env.session("draining authority holder");
    const audit = await installAgentErrorAudit(
      session,
      f.scaffold.taskId,
      f.scaffold.coordinator.id,
    );
    setTestDb(db);
    const server = await startRuntimeWsTestServer({
      observeSignal: (_signal, ctx) => {
        started.push(ctx.signalId);
      },
      afterSignal: (_signal, ctx) => {
        completed.add(ctx.signalId);
      },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const acks = new Set<string>();
    ws.on("message", (raw) => {
      const frame = JSON.parse(
        Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Buffer.from(raw as ArrayBuffer).toString("utf8"),
      ) as object;
      const ack = signalAckSchema.safeParse(frame);
      if (ack.success) acks.add(ack.data.signalId);
    });
    const cursor = async () =>
      (
        await session.db
          .select()
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, f.runtimeId))
      )[0]?.sequence;
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const connectionId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId: f.runtimeId,
            apiKey: key,
            connectionId,
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            capabilities: [],
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
          }),
        ),
      );
      await ws.waitForAdmission();
      const snapshotId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                {
                  agentId: String(f.scaffold.coordinator.id),
                  executionGeneration: 0,
                  spawnIncarnationId: f.spawnIncarnationId,
                  turnEpoch: f.turnEpoch,
                  state: "working",
                  pid: 1234,
                },
              ],
              connectionId,
              { streamEpoch: f.streamEpoch, stateSequenceHighWater: 0 },
            ),
            snapshotId,
          ),
        ),
      );
      await waitFor(() => completed.has(snapshotId), {
        message: "drain fixture snapshot did not complete",
      });
      await server.settle();
      await ws.waitForReady();
      expect(await cursor()).toBe(0);
      await holder.query("BEGIN");
      await holder.query(
        "SELECT runtime_id FROM runtime_authority_gates WHERE runtime_id=$1 FOR UPDATE",
        [f.runtimeId],
      );
      const drainId = crypto.randomUUID();
      const followerId = crypto.randomUUID();
      ws.send(JSON.stringify(signalEnvelope({ type: "RuntimeDraining" }, drainId)));
      ws.send(
        JSON.stringify(
          signalEnvelope(
            {
              type: "AgentStateChanged",
              agentId: String(f.scaffold.coordinator.id),
              executionGeneration: 0,
              spawnIncarnationId: f.spawnIncarnationId,
              turnEpoch: f.turnEpoch,
              streamEpoch: f.streamEpoch,
              stateSequence: 1,
              state: { newState: "idle" },
            },
            followerId,
          ),
        ),
      );
      await waitFor(() => observed.timeouts().length > 0, {
        message: "drain never encountered 55P03",
      });
      expect(
        observed.timeouts().some((query) => query.sql.includes("runtime_authority_gates")),
      ).toBe(true);
      expect(started).not.toContain(followerId);
      expect(completed.has(drainId)).toBe(false);
      expect(await cursor()).toBe(0);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      const [notDraining] = await session.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, f.runtimeId));
      expect(notDraining?.drainingInstanceId).toBeNull();
      expect(localReadySessions().some((ready) => ready.connectionId === connectionId)).toBe(true);
      await audit.assertClean(env);
      await holder.query("ROLLBACK");
      await waitFor(() => completed.has(drainId) && acks.has(followerId), {
        message: "drain/follower did not complete on the same socket after release",
      });
      await server.settle();
      expect(started.indexOf(followerId)).toBeGreaterThan(started.lastIndexOf(drainId));
      expect(await cursor()).toBe(1);
      expect(acks.has(drainId)).toBe(false);
      expect(
        await session.db
          .select({ id: runtimeSignalReceipts.signalId })
          .from(runtimeSignalReceipts)
          .where(eq(runtimeSignalReceipts.signalId, drainId)),
      ).toEqual([]);
      expect(
        await session.db
          .select({ id: events.id })
          .from(events)
          .where(
            and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "RuntimeDisconnected")),
          ),
      ).toEqual([]);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      const [draining] = await session.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, f.runtimeId));
      expect(draining?.drainingInstanceId).toBe(TEST_RUNTIME_INSTANCE_ID);
      expect(localReadySessions().some((ready) => ready.connectionId === connectionId)).toBe(false);
      await audit.assertClean(env);
    } finally {
      await holder.query("ROLLBACK");
      ws.terminate();
      await server.close();
      resetRuntimeConnectionsForTests();
      setTestDb(session.db);
      await observed.restore();
      await audit.drop();
      await holder.end();
    }
  }, 30_000);

  it("retries a lock-timed-out ordered receipt on the same socket while other task lanes commit", async () => {
    const f = await fixture("working", false, "running", false, 1234, ulid());
    const other = await scaffoldTask(session.db, {
      accountId: f.scaffold.accountId,
      userId: f.scaffold.userId,
      coordinatorState: "working",
      taskSlug: `lock-retry-other-${crypto.randomUUID().slice(0, 8)}`,
    });
    await session.db
      .update(tasks)
      .set({ runtimeId: f.runtimeId })
      .where(eq(tasks.id, other.taskId));
    await session.db
      .update(agents)
      .set({
        runtimeId: f.runtimeId,
        turnIncarnationId: f.spawnIncarnationId,
        turnEpoch: f.turnEpoch,
        pid: 1235,
      })
      .where(eq(agents.id, other.coordinator.id));
    await seedAgentLifecycleProjection(session.db, other.coordinator.id);
    const pool = env.pool(8);
    let lockTimeouts = 0;
    instrumentPostgresPool(pool, {
      observe: (event) => {
        if (event.type === "query-end" && event.query?.errorCode === "55P03") lockTimeouts += 1;
      },
    });
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const key = `rt_${ulid()}`;
    await session.db
      .update(runtimes)
      .set({ apiKeyHash: hashApiKey(key) })
      .where(eq(runtimes.id, f.runtimeId));
    const started: string[] = [];
    const completed = new Set<string>();
    const server = await startRuntimeWsTestServer({
      observeSignal: (_signal, ctx) => {
        started.push(ctx.signalId);
      },
      afterSignal: (_signal, ctx) => {
        completed.add(ctx.signalId);
      },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    let closed = false;
    ws.on("close", () => {
      closed = true;
    });
    const acks = new Set<string>();
    ws.on("message", (raw) => {
      const frame = JSON.parse(
        Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Buffer.from(raw as ArrayBuffer).toString("utf8"),
      ) as object;
      const ack = signalAckSchema.safeParse(frame);
      if (ack.success) acks.add(ack.data.signalId);
      const command = controlPlaneToRuntimeMessageSchema.safeParse(frame);
      if (command.success)
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: command.data.commandId,
            accepted: true,
          }),
        );
    });
    const holder = await env.session("runtime signal lock-timeout holder");
    const cursor = async () =>
      (
        await session.db
          .select({ sequence: runtimeStateStreamCursors.sequence })
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, f.runtimeId))
      )[0]?.sequence;
    const state = (
      agent: { id: number },
      stateSequence: number,
      newState: "working" | "idle",
    ): RuntimeSignal => ({
      type: "AgentStateChanged",
      agentId: String(agent.id),
      executionGeneration: 0,
      spawnIncarnationId: f.spawnIncarnationId,
      turnEpoch: f.turnEpoch,
      streamEpoch: f.streamEpoch,
      stateSequence,
      state: { newState },
    });
    const send = (signal: RuntimeSignal) => {
      const signalId = crypto.randomUUID();
      ws.send(JSON.stringify(signalEnvelope(signal, signalId)));
      return signalId;
    };
    setTestDb(db);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const connectionId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId: f.runtimeId,
            apiKey: key,
            connectionId,
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            capabilities: [],
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
          }),
        ),
      );
      await ws.waitForAdmission();
      const owner = {
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        turnEpoch: f.turnEpoch,
        state: "working" as const,
      };
      const snapshotId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              [
                { agentId: String(f.scaffold.coordinator.id), ...owner, pid: 1234 },
                { agentId: String(other.coordinator.id), ...owner, pid: 1235 },
              ],
              connectionId,
              { streamEpoch: f.streamEpoch, stateSequenceHighWater: 0 },
            ),
            snapshotId,
          ),
        ),
      );
      await waitFor(() => completed.has(snapshotId), { message: "snapshot did not complete" });
      await server.settle();
      expect(await cursor()).toBe(0);

      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
      const lockedHead = send(state(f.scaffold.coordinator, 1, "idle"));
      const otherTask = send(state(other.coordinator, 2, "idle"));
      const lockedFollower = send(state(f.scaffold.coordinator, 3, "working"));

      // The other task's lane commits and ACKs while the head waits on the lock.
      await waitFor(() => acks.has(otherTask), {
        timeout: 15_000,
        message: "unrelated task lane did not ACK",
      });
      // At least one 2s lock_timeout attempt failed and was retried in place.
      await waitFor(() => lockTimeouts > 0, {
        timeout: 15_000,
        message: "locked receipt never hit lock_timeout",
      });
      expect(acks.has(lockedHead)).toBe(false);
      expect(started).not.toContain(lockedFollower);
      expect(await cursor()).toBe(0);
      expect(ws.readyState).toBe(WebSocket.OPEN);

      await holder.query("COMMIT");
      await waitFor(() => acks.has(lockedHead) && acks.has(lockedFollower), {
        timeout: 30_000,
        message: "locked task lane did not ACK after release",
      });
      expect(started.indexOf(lockedFollower)).toBeGreaterThan(started.lastIndexOf(lockedHead));
      await waitFor(async () => (await cursor()) === 3, {
        message: "cursor did not advance past the released hole",
      });
      expect(closed).toBe(false);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      const receipts = await session.db
        .select({ signalId: runtimeSignalReceipts.signalId })
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
            inArray(runtimeSignalReceipts.signalId, [lockedHead, otherTask, lockedFollower]),
          ),
        );
      expect(receipts).toHaveLength(3);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      ws.terminate();
      await server.close();
      resetRuntimeConnectionsForTests();
      setTestDb(session.db);
    }
  }, 60_000);

  it("crosses receipt finalization with chat, task settlement and retention owner locks repeatedly", async () => {
    const f = await fixture("working", false, "running", false, 1234);
    const pool = env.pool(12);
    const trace = instrumentPostgresPool(pool);
    const setupErrors: Error[] = [];
    // Every physical connection has a bounded lock wait; a 55P03/40P01 rejects
    // the operation and fails this proof instead of being retried by the harness.
    pool.on("connect", (client) => {
      void client
        .query("SET lock_timeout = '10s'")
        .catch((error: Error) => setupErrors.push(error));
    });
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const boundary = createTaskEntityMutationBoundary({
      db,
      store: new InMemoryTaskEntityStore(),
      publish: () => undefined,
    });
    const token = crypto.randomUUID();
    await session.db
      .update(tasks)
      .set({
        taskDataRetentionClaimToken: token,
        taskDataRetentionClaimUntil: new Date(Date.now() + 120_000),
      })
      .where(eq(tasks.id, f.scaffold.taskId));
    const [retentionOwner] = await session.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, f.scaffold.taskId));
    if (!retentionOwner) throw new Error("missing retention owner");
    await seedCompletedReceiptHistory(f.runtimeId, `crossed-${crypto.randomUUID()}-`, 10_255);
    await session.db.insert(runtimeSignalReceiptRetention).values({
      runtimeId: f.runtimeId,
      completedCount: 10_255,
    });
    const beforeDeadlocks = await deadlockCount(env, [session]);
    const now = new Date();
    const caller = taskOrchestrationRouter.createCaller({
      db,
      session: {
        session: {
          id: crypto.randomUUID(),
          userId: f.scaffold.userId,
          expiresAt: new Date(now.getTime() + 86_400_000),
          token: "test-token",
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: f.scaffold.accountId,
        },
        user: {
          id: f.scaffold.userId,
          name: "testuser",
          email: "crossed@test.local",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
    setTestDb(db);
    const completedIds: string[] = [];
    trace.start();
    try {
      for (let round = 0; round < 6; round++) {
        const receiptWork = Array.from({ length: 4 }, (_, index) => {
          const signalId = crypto.randomUUID();
          completedIds.push(signalId);
          return handleRuntimeSignal(
            agentMessageSignal(f, round * 4 + index + 30_000),
            receiptContext({
              runtimeId: f.runtimeId,
              connectionId: f.connectionId,
              signalId,
              sessionAuthority: f.authority,
              isSessionAuthoritative: () => true,
            }),
          );
        });
        const settled = boundary.settle(
          db.transaction((tx) =>
            boundary.mutateInTransaction(tx, f.scaffold.taskId, async (ownerTx) => {
              await ownerTx
                .update(tasks)
                .set({ title: `crossed settlement ${String(round)}` })
                .where(eq(tasks.id, f.scaffold.taskId));
              return { value: round, sources: ["tasks.title"] };
            }),
          ),
          [f.scaffold.taskId],
        );
        // This is the real retention job's owner/state inspection, not destructive
        // cleanup of a live task. It must lock and decline the running owner.
        const outcomes = await Promise.allSettled([
          ...receiptWork,
          settled,
          runTaskDataRetention(db, retentionOwner),
          caller.sendCoordinatorInput({
            projectId: f.scaffold.projectId,
            taskId: f.scaffold.taskId,
            text: `crossed chat ${String(round)}`,
            commandId: crypto.randomUUID(),
          }),
        ]);
        expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
      }
      expect(setupErrors).toEqual([]);
      // Include failures transparently retried by owner helpers, not only
      // rejected operations: the proof permits no deadlock or lock timeout.
      expect(trace.queries.filter((query) => query.error !== undefined)).toEqual([]);
      expect(await deadlockCount(env, [session])).toBe(beforeDeadlocks);
      const committed = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
            inArray(runtimeSignalReceipts.signalId, completedIds),
          ),
        );
      expect(committed).toHaveLength(24);
      expect(committed.every((receipt) => receipt.result === "completed")).toBe(true);
      const [counter] = await db
        .select()
        .from(runtimeSignalReceiptRetention)
        .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
      expect(counter?.completedCount).toBe(10_023);
    } finally {
      await drainBackground();
      trace.restore();
      setTestDb(session.db);
    }
  }, 120_000);

  it("keeps the receipt task lock across a concurrent update's TOAST window against retention", async () => {
    // PostgreSQL's heap_update releases the buffer while it TOASTs the new
    // version, then rewrites the old tuple's xmax from values computed before.
    // A KEY SHARE granted in that window vanishes; retention's FOR UPDATE then
    // passes the receipt's task lock and waits on its task_states row while the
    // receipt's event FK check waits on retention. REINDEX of the TOAST table
    // parks the update inside the window.
    const f = await fixture("working", false, "running", false, 1234);
    const pool = env.pool(4);
    const trace = instrumentPostgresPool(pool);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const token = crypto.randomUUID();
    await session.db
      .update(tasks)
      .set({
        taskDataRetentionClaimToken: token,
        taskDataRetentionClaimUntil: new Date(Date.now() + 120_000),
      })
      .where(eq(tasks.id, f.scaffold.taskId));
    const retentionOwner = must(
      (await session.db.select().from(tasks).where(eq(tasks.id, f.scaffold.taskId)))[0],
      "missing retention owner",
    );
    const [toast] = await env.readCommitted<{ name: string }>(
      "SELECT reltoastrelid::regclass::text AS name FROM pg_class WHERE oid = 'tasks'::regclass",
    );
    const toastGate = await env.session("tasks TOAST gate");
    const updater = await env.session("non-key task update");
    const agentGate = await env.session("receipt agent gate");
    const beforeDeadlocks = await deadlockCount(env, [session]);
    // pg_stat_activity truncates the owner queries, so waits are matched by blocker.
    const lockWaiters = () =>
      env.readCommitted<{ pid: number; blockers: number[] }>(
        `SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
    await agentGate.query("BEGIN");
    await agentGate.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [
      f.scaffold.coordinator.id,
    ]);
    await toastGate.query("BEGIN");
    await toastGate.query(`REINDEX TABLE ${must(toast, "missing tasks TOAST table").name}`);
    setTestDb(db);
    trace.start();
    try {
      const update = updater.query("UPDATE tasks SET title = $1 WHERE id = $2", [
        randomBytes(12_000).toString("base64"),
        f.scaffold.taskId,
      ]);
      expect(await env.waitUntilBlocked(updater, { operation: update })).toContain(toastGate.pid);
      const receipt = handleRuntimeSignal(
        agentMessageSignal(f, 50_000),
        receiptContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          signalId: crypto.randomUUID(),
          sessionAuthority: f.authority,
          isSessionAuthoritative: () => true,
        }),
      );
      // The owner lock either waits for the in-window update or, as KEY SHARE,
      // is granted at once and parks at the agent row.
      await waitFor(async () =>
        (await lockWaiters()).some(
          (row) =>
            (row.pid !== updater.pid && row.blockers.includes(updater.pid)) ||
            row.blockers.includes(agentGate.pid),
        ),
      );
      await toastGate.query("COMMIT");
      await update;
      const parked = await waitFor(async () =>
        (await lockWaiters()).find((row) => row.blockers.includes(agentGate.pid)),
      );
      const retention = runTaskDataRetention(db, retentionOwner);
      await waitFor(async () =>
        (await lockWaiters()).some((row) => row.blockers.includes(parked.pid)),
      );
      await agentGate.query("COMMIT");
      const outcomes = await Promise.allSettled([receipt, retention]);
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
      expect(trace.queries.filter((query) => query.error !== undefined)).toEqual([]);
      expect(await deadlockCount(env, [session])).toBe(beforeDeadlocks);
      const [event] = await env.readCommitted<{ id: string }>(
        `SELECT id FROM events WHERE task_id = $1 AND payload->>'text' = 'message-50000'`,
        [f.scaffold.taskId],
      );
      expect(event).toBeDefined();
    } finally {
      await toastGate.query("ROLLBACK").catch(() => undefined);
      await agentGate.query("ROLLBACK").catch(() => undefined);
      await drainBackground();
      trace.restore();
      setTestDb(session.db);
    }
  }, 120_000);

  it("keeps receipt finalization work flat with 100 unrelated task owners", async () => {
    const f = await fixture("working", false, "running", false, 1234);
    const pool = env.pool(5);
    const trace = instrumentPostgresPool(pool);
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    const samples: ReturnType<typeof driverCounts>[] = [];
    let ordinal = 40_000;
    const receive = () =>
      handleRuntimeSignal(
        agentMessageSignal(f, ordinal++),
        receiptContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          signalId: crypto.randomUUID(),
          sessionAuthority: f.authority,
          isSessionAuthoritative: () => true,
        }),
      );
    setTestDb(db);
    try {
      await receive();
      await drainBackground();
      for (const population of [0, 100]) {
        if (population > 0) {
          setTestDb(session.db);
          for (let index = 0; index < population; index++) {
            const id = ulid();
            await createTaskWithLifecycle(session.db, {
              task: withTaskExecutionPolicy({
                id,
                projectId: f.scaffold.projectId,
                number: index + 2,
                kind: "regular",
                deliveryCode: "required",
                resultRequirement: "required",
                workflowId: f.scaffold.workflowId,
                slug: `unrelated-${String(index)}`,
                title: "Unrelated owner",
                content: "Not started",
                createdBy: f.scaffold.userId,
              }),
              commandId: crypto.randomUUID(),
              ingress: "browser",
              receipt: { scope: "project", scopeId: f.scaffold.projectId },
            });
          }
          setTestDb(db);
        }
        trace.start();
        await receive();
        trace.stop();
        samples.push(driverCounts(trace.queries, trace.checkouts));
        await drainBackground();
      }
      expect(samples[1]).toEqual(samples[0]);
      console.info(
        "RECEIPT_FINALIZATION_SCALING",
        JSON.stringify({ populations: [0, 100], samples }),
      );
    } finally {
      trace.stop();
      setTestDb(session.db);
    }
  }, 120_000);

  it("bounds receipt completion and replay while a snapshot retains obsolete lease entries", async () => {
    const f = await fixture();
    await seedCompletedReceiptHistory(f.runtimeId, `snapshot-${crypto.randomUUID()}-`, 10_000);
    await session.db.insert(runtimeSignalReceiptRetention).values({
      runtimeId: f.runtimeId,
      completedCount: 10_000,
    });
    await session.query("ANALYZE runtime_signal_receipts");

    const snapshot = await env.session("receipt obsolete-version snapshot");
    const signals = Array.from({ length: RECEIPT_HOT_PATH_BATCH * 2 }, (_, ordinal) => ({
      signal: agentMessageSignal(f, ordinal),
      ctx: receiptContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        signalId: crypto.randomUUID(),
        sessionAuthority: f.authority,
        isSessionAuthoritative: () => true,
      }),
    }));
    try {
      await snapshot.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      // Establish the snapshot before churn to retain obsolete lease index
      // entries regardless of vacuum timing or file-worker load.
      await snapshot.query("SELECT pg_current_snapshot()");
      for (const item of signals.slice(0, RECEIPT_HOT_PATH_BATCH)) {
        await handleRuntimeSignal(item.signal, item.ctx);
      }

      const measuredSignals = signals.slice(RECEIPT_HOT_PATH_BATCH);
      for (const { phase, statementLimit } of [
        // The folded receipt transaction includes its gate and fresh authority read.
        { phase: "completion", statementLimit: 11 },
        { phase: "replay", statementLimit: 7 },
      ]) {
        const perSignal: number[] = [];
        const work = await measureSignals(async () => {
          for (const item of measuredSignals) {
            const start = statements.length;
            await handleRuntimeSignal(item.signal, item.ctx);
            perSignal.push(statements.length - start);
          }
        }, [snapshot]);
        for (const count of perSignal) {
          expect(count).toBeGreaterThan(0);
          expect(count).toBeLessThanOrEqual(statementLimit);
        }
        expect(work.sequential).toBe(0);
        expect(work.indexed).toBeGreaterThanOrEqual(RECEIPT_HOT_PATH_BATCH);
        expect(work.indexed, `${phase}: ${JSON.stringify(work.indexes)}`).toBeLessThanOrEqual(
          RECEIPT_HOT_PATH_BATCH * 32,
        );
        expect(work.heap).toBeLessThanOrEqual(RECEIPT_HOT_PATH_BATCH * 32);
      }
      const [retention] = await session.db
        .select()
        .from(runtimeSignalReceiptRetention)
        .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
      expect(retention?.completedCount).toBe(10_000 + signals.length);
    } finally {
      await snapshot.query("ROLLBACK");
      await snapshot.end();
    }
  }, 180_000);

  for (const historySize of [10_000, 100_000]) {
    it(
      `keeps ${String(historySize)}-row receipt completion and replay query work history-independent`,
      { timeout: 180_000 },
      async () => {
        const f = await fixture();
        const prefix = `hot-${String(historySize)}-${crypto.randomUUID()}-`;
        await seedCompletedReceiptHistory(f.runtimeId, prefix, historySize);
        await session.db.insert(runtimeSignalReceiptRetention).values({
          runtimeId: f.runtimeId,
          completedCount: 10_000,
        });
        await session.query("ANALYZE runtime_signal_receipts");

        const signals = Array.from({ length: RECEIPT_HOT_PATH_BATCH }, (_, index) => ({
          signalId: crypto.randomUUID(),
          signal: agentMessageSignal(f, historySize + index),
        }));
        const ctx = (signalId: string) =>
          receiptContext({
            runtimeId: f.runtimeId,
            connectionId: f.connectionId,
            signalId,
            sessionAuthority: f.authority,
            isSessionAuthoritative: () => true,
          });

        const completePerSignal: number[] = [];
        const completion = await measureSignals(async () => {
          for (const item of signals) {
            const start = statements.length;
            await handleRuntimeSignal(item.signal, ctx(item.signalId));
            completePerSignal.push(statements.length - start);
          }
        });
        const replayPerSignal: number[] = [];
        const replay = await measureSignals(async () => {
          for (const item of signals) {
            const start = statements.length;
            await handleRuntimeSignal(item.signal, ctx(item.signalId));
            replayPerSignal.push(statements.length - start);
          }
        });
        for (const count of completePerSignal) {
          expect(count).toBeGreaterThan(0);
          // The folded receipt transaction includes its gate and fresh authority read.
          expect(count).toBeLessThanOrEqual(11);
        }
        for (const count of replayPerSignal) {
          expect(count).toBeGreaterThan(0);
          // Gate SHARE precedes the separate fresh runtime tuple read on replay.
          expect(count).toBeLessThanOrEqual(7);
        }
        for (const work of [completion, replay]) {
          expect(work.statements.length).toBeGreaterThan(0);
          expect(
            work.statements.filter((query) =>
              /count\s*\(\s*\*\s*\)[\s\S]*runtime_signal_receipts/i.test(query),
            ),
          ).toEqual([]);
          expect(work.sequential).toBe(0);
          expect(work.indexed).toBeGreaterThanOrEqual(RECEIPT_HOT_PATH_BATCH);
          expect(work.indexed, JSON.stringify(work.indexes)).toBeLessThanOrEqual(
            RECEIPT_HOT_PATH_BATCH * 32,
          );
          expect(work.heap).toBeLessThanOrEqual(RECEIPT_HOT_PATH_BATCH * 32);
        }
        completionCounts.push(completePerSignal);
        replayCounts.push(replayPerSignal);
        if (completionCounts.length === 2) {
          expect(completionCounts[1]).toEqual(completionCounts[0]);
          expect(replayCounts[1]).toEqual(replayCounts[0]);
        }
        const [retention] = await session.db
          .select()
          .from(runtimeSignalReceiptRetention)
          .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
        expect(retention?.completedCount).toBe(10_000 + RECEIPT_HOT_PATH_BATCH);

        const lookup = session.db
          .select({ result: runtimeSignalReceipts.result })
          .from(runtimeSignalReceipts)
          .where(
            and(
              eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
              eq(runtimeSignalReceipts.signalId, signals[0]?.signalId ?? "missing"),
            ),
          )
          .limit(1);
        const lookupExplain = await session.db.execute<ExplainRow>(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(lookup.getSQL()),
        );
        const lookupRoot = planRoot(lookupExplain.rows);
        const lookupPlan = JSON.stringify(lookupRoot);
        expectBoundedScans(lookupRoot, ["runtime_signal_receipts"], 1);
        expect(lookupPlan).toMatch(/runtime_signal_receipts_(?:pkey|runtime_id_signal_id_pk)/);

        await session.query("BEGIN");
        try {
          const sweepExplain = await withRuntimeSignalReceiptSweepPlan(session.db, () =>
            session.db.execute<ExplainRow>(
              sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(
                runtimeSignalReceiptSweepSql(f.runtimeId, signals[0]?.signalId ?? "missing"),
              ),
            ),
          );
          expectBoundedSweepPlan(planRoot(sweepExplain.rows));
        } finally {
          await session.query("ROLLBACK");
        }
      },
    );
  }

  it("initializes a missing retention counter with the exact completed count", async () => {
    const f = await fixture();
    const historySize = 37;
    await seedCompletedReceiptHistory(f.runtimeId, `upgrade-${crypto.randomUUID()}-`, historySize);
    const signalId = crypto.randomUUID();
    await handleRuntimeSignal(
      agentMessageSignal(f, historySize),
      receiptContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        signalId,
        sessionAuthority: f.authority,
        isSessionAuthoritative: () => true,
      }),
    );
    const [retention] = await session.db
      .select()
      .from(runtimeSignalReceiptRetention)
      .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
    expect(retention?.completedCount).toBe(historySize + 1);
  }, 60_000);

  it.each(["missing", "null", "initialized"] as const)(
    "counts a coalesced ordered receipt batch exactly with a %s counter",
    async (counter) => {
      const f = await fixture("working");
      if (counter === "missing") {
        await session.db
          .delete(runtimeSignalReceiptRetention)
          .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
      } else {
        const completedCount = counter === "null" ? null : 0;
        await session.db
          .insert(runtimeSignalReceiptRetention)
          .values({ runtimeId: f.runtimeId, completedCount })
          .onConflictDoUpdate({
            target: runtimeSignalReceiptRetention.runtimeId,
            set: { completedCount },
          });
      }
      const signal = (stateSequence: number): RuntimeSignal => ({
        type: "AgentStateChanged",
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: f.spawnIncarnationId,
        turnEpoch: f.turnEpoch,
        streamEpoch: f.streamEpoch,
        stateSequence,
        state: { newState: "working" },
      });
      const absorbed = { signalId: crypto.randomUUID(), signal: signal(1) };
      const survivor = { signalId: crypto.randomUUID(), signal: signal(2) };
      const context = {
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        sessionAuthority: f.authority,
      };
      expect(
        await handleRuntimeSignal(
          survivor.signal,
          receiptContext({
            ...context,
            signalId: survivor.signalId,
            supersededSignals: [absorbed],
          }),
        ),
      ).toMatchObject({ ack: "completed" });
      expect(
        await handleRuntimeSignal(
          absorbed.signal,
          receiptContext({ ...context, signalId: absorbed.signalId }),
        ),
      ).toMatchObject({ ack: "replayed" });
      const receipts = await session.db
        .select({ id: runtimeSignalReceipts.signalId, result: runtimeSignalReceipts.result })
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.runtimeId, f.runtimeId));
      expect(receipts).toHaveLength(2);
      expect(receipts).toEqual(
        expect.arrayContaining(
          [absorbed, survivor].map(({ signalId }) => ({ id: signalId, result: "completed" })),
        ),
      );
      const [retention] = await session.db
        .select()
        .from(runtimeSignalReceiptRetention)
        .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
      expect(retention?.completedCount).toBe(receipts.length);
    },
  );

  it("skips a receipt completing under a lease lock and counts only deleted finished receipts", async () => {
    const f = await fixture();
    // Only this fixture's receipts can be due in the shared test database.
    const now = new Date("1969-12-31T00:00:00Z");
    const old = new Date(now.getTime() - 24 * 3600_000);
    const locked = crypto.randomUUID();
    const legacy = crypto.randomUUID();
    const present = crypto.randomUUID();
    await session.db.insert(runtimeSignalReceipts).values([
      {
        runtimeId: f.runtimeId,
        signalId: locked,
        signalType: "AgentMessage",
        result: "pending",
        createdAt: old,
      },
      {
        runtimeId: f.runtimeId,
        signalId: legacy,
        signalType: "AgentMessage",
        result: "processed",
        createdAt: old,
      },
      {
        runtimeId: f.runtimeId,
        signalId: present,
        signalType: "AgentMessage",
        result: "completed",
        completedAt: now,
        createdAt: now,
      },
    ]);
    const holder = await env.session("held receipt completion");
    await holder.query("BEGIN");
    try {
      await holder.query(
        "UPDATE runtime_signal_receipts SET result='completed', completed_at=$3 WHERE runtime_id=$1 AND signal_id=$2",
        [f.runtimeId, locked, now],
      );
      await session.query("SET statement_timeout='3s'");
      try {
        await runTasklessExpiry(session.db, { tables: ["runtime_signal_receipts"], now });
      } finally {
        await session.query("RESET statement_timeout");
      }
      await holder.query(
        "UPDATE runtime_signal_receipt_retention SET completed_count=completed_count+1 WHERE runtime_id=$1",
        [f.runtimeId],
      );
      await holder.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    const [counter] = await session.db
      .select()
      .from(runtimeSignalReceiptRetention)
      .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
    expect(counter?.completedCount).toBe(2);
    expect(
      await session.db
        .select({ id: runtimeSignalReceipts.signalId })
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.runtimeId, f.runtimeId)),
    ).toEqual(expect.arrayContaining([{ id: present }, { id: locked }]));
    expect(
      await session.db
        .select()
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.signalId, legacy)),
    ).toEqual([]);
    // Retire this fixture's survivors before the next shared-table expiry test.
    await session.db.transaction(async (tx) => {
      await tx
        .delete(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.runtimeId, f.runtimeId));
      await tx
        .update(runtimeSignalReceiptRetention)
        .set({ completedCount: 0 })
        .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
    });
  }, 60_000);

  it("does not lock a receipt ahead of an old cap sweep holding its counter", async () => {
    const f = await fixture();
    const now = new Date("1970-01-02T00:01:00Z");
    const id = crypto.randomUUID();
    await session.db.insert(runtimeSignalReceipts).values({
      runtimeId: f.runtimeId,
      signalId: id,
      signalType: "AgentMessage",
      result: "processed",
      createdAt: new Date(0),
    });
    await session.db.insert(runtimeSignalReceiptRetention).values({
      runtimeId: f.runtimeId,
      completedCount: 1,
    });
    const oldCap = await env.session("old blocking cap sweep");
    try {
      await oldCap.query("BEGIN");
      await oldCap.query("SET LOCAL statement_timeout='3s'");
      await oldCap.query(
        "SELECT runtime_id FROM runtime_signal_receipt_retention WHERE runtime_id=$1 FOR UPDATE",
        [f.runtimeId],
      );
      const expiry = runTasklessExpiry(session.db, { tables: ["runtime_signal_receipts"], now });
      const drained = Promise.allSettled([expiry]);
      try {
        expect(await env.waitUntilBlocked(session, { operation: expiry })).toContain(oldCap.pid);
        await oldCap.query(
          "DELETE FROM runtime_signal_receipts WHERE runtime_id=$1 AND signal_id=$2",
          [f.runtimeId, id],
        );
        await oldCap.query(
          "UPDATE runtime_signal_receipt_retention SET completed_count=completed_count-1 WHERE runtime_id=$1",
          [f.runtimeId],
        );
        await oldCap.query("COMMIT");
      } finally {
        await oldCap.query("ROLLBACK");
        await drained;
      }
      expect((await expiry).deleted).toBe(0);
      expect(
        await env.readCommitted(
          "SELECT completed_count FROM runtime_signal_receipt_retention WHERE runtime_id=$1",
          [f.runtimeId],
        ),
      ).toEqual([{ completed_count: 0 }]);
    } finally {
      await oldCap.end();
    }
  }, 60_000);

  it("reaches the cap while expiry and a locked oldest receipt coexist", async () => {
    const f = await fixture();
    const now = new Date("1970-01-02T00:01:00Z");
    const id = crypto.randomUUID();
    await seedCompletedReceiptHistory(f.runtimeId, "cap-race-", 10_254);
    await session.db.insert(runtimeSignalReceipts).values({
      runtimeId: f.runtimeId,
      signalId: id,
      signalType: "AgentMessage",
      result: "processed",
      createdAt: new Date(0),
    });
    await session.db.insert(runtimeSignalReceiptRetention).values({
      runtimeId: f.runtimeId,
      completedCount: 10_255,
    });
    const holder = await env.session("lock oldest cap receipt");
    const sweeper = await env.session("expire during cap");
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT signal_id FROM runtime_signal_receipts WHERE runtime_id=$1 AND signal_id=$2 FOR UPDATE",
        [f.runtimeId, id],
      );
      await session.query("SET statement_timeout='5s'");
      try {
        const [expiry] = await Promise.all([
          runTasklessExpiry(sweeper.db, { tables: ["runtime_signal_receipts"], now }),
          handleRuntimeSignal(
            agentMessageSignal(f, 10_255),
            receiptContext({
              runtimeId: f.runtimeId,
              connectionId: f.connectionId,
              signalId: crypto.randomUUID(),
              sessionAuthority: f.authority,
              isSessionAuthoritative: () => true,
            }),
          ),
        ]);
        expect(expiry.deleted).toBe(0);
      } finally {
        await session.query("RESET statement_timeout");
      }
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
      await sweeper.end();
    }
    expect(
      await env.readCommitted(
        `SELECT completed_count,
        (SELECT count(*)::int FROM runtime_signal_receipts
        WHERE runtime_id=$1 AND result IN ('completed','processed')) AS actual
      FROM runtime_signal_receipt_retention WHERE runtime_id=$1`,
        [f.runtimeId],
      ),
    ).toEqual([{ completed_count: 10_000, actual: 10_000 }]);
  }, 60_000);

  it("sweeps by tuple id while planner statistics predate the runtime's history", async () => {
    const f = await fixture();
    const other = await fixture();
    const explainSweep = async () =>
      planRoot(
        (
          await session.db.execute<ExplainRow>(
            sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(
              runtimeSignalReceiptSweepSql(f.runtimeId, "missing"),
            ),
          )
        ).rows,
      );
    await session.query("BEGIN");
    try {
      // Statistics taken before this runtime had history, without a runtime_id
      // distribution: the default equality estimate puts the runtime at a few
      // rows, as stale production statistics do. Everything here rolls back.
      await session.query("TRUNCATE runtime_signal_receipts");
      await seedCompletedReceiptHistory(other.runtimeId, `other-${crypto.randomUUID()}-`, 4_000);
      await session.query("ANALYZE runtime_signal_receipts");
      await session.query(
        "SELECT pg_clear_attribute_stats('public', 'runtime_signal_receipts', 'runtime_id', false)",
      );
      await seedCompletedReceiptHistory(f.runtimeId, `unanalyzed-${crypto.randomUUID()}-`, 10_256);
      // Negative control: planned bare, the sweep sorts a scan of the whole history.
      const bare = await explainSweep();
      expect(
        nodes(bare).some(
          (node) =>
            node["Relation Name"] === "runtime_signal_receipts" && node["Actual Rows"] > 257,
        ),
        JSON.stringify(bare),
      ).toBe(true);
      const root = await withRuntimeSignalReceiptSweepPlan(session.db, explainSweep);
      expect(root["Actual Rows"]).toBe(256);
      expectBoundedSweepPlan(root);
    } finally {
      await session.query("ROLLBACK");
      await session.query("ANALYZE runtime_signal_receipts");
    }
  });

  it(
    "sweeps completed receipts only at the high-water and keeps row count bounded",
    { timeout: 120_000 },
    async () => {
      const f = await fixture();
      const prefix = `bounded-${crypto.randomUUID()}-`;
      await seedCompletedReceiptHistory(f.runtimeId, prefix, 9_999);
      await session.db.insert(runtimeSignalReceiptRetention).values({
        runtimeId: f.runtimeId,
        completedCount: 9_999,
      });
      await session.db.insert(runtimeSignalReceipts).values([
        {
          runtimeId: f.runtimeId,
          signalId: `${prefix}pending`,
          signalType: "AgentMessage",
          payloadHash: "1".repeat(64),
          result: "pending",
        },
        {
          runtimeId: f.runtimeId,
          signalId: `${prefix}leased`,
          signalType: "AgentMessage",
          payloadHash: "2".repeat(64),
          result: "leased",
          leaseToken: crypto.randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      ]);

      // Seed 256 new completions in the same state the exact O(1) counter would
      // have reached, then let one real handler completion cross the threshold.
      await seedCompletedReceiptHistory(f.runtimeId, `${prefix}new-`, 256);
      await session.db
        .update(runtimeSignalReceiptRetention)
        .set({ completedCount: 10_255 })
        .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
      const signalId = crypto.randomUUID();
      const completedSignal = agentMessageSignal(f, 10_256);
      // Model a long-lived pending delivery: once completed it is older than
      // every retained receipt, but must survive this transaction so the
      // WebSocket boundary can observe completed and emit its ACK.
      await session.db.insert(runtimeSignalReceipts).values({
        runtimeId: f.runtimeId,
        signalId,
        ...runtimeSignalReceiptIdentity(completedSignal),
        result: "pending",
        createdAt: new Date("2000-01-01T00:00:00.000Z"),
      });
      const work = await measureSignals(() =>
        handleRuntimeSignal(
          completedSignal,
          receiptContext({
            runtimeId: f.runtimeId,
            connectionId: f.connectionId,
            signalId,
            sessionAuthority: f.authority,
            isSessionAuthoritative: () => true,
          }),
        ),
      );
      // The sweep is planned under its scoped settings, restored before commit.
      const plannerStep = (query: string) =>
        query.includes("set_config('enable_bitmapscan', 'off'")
          ? "plan"
          : query.includes("set_config('enable_bitmapscan', $1")
            ? "restore"
            : /^\s*with doomed as materialized/i.test(query)
              ? "sweep"
              : /^commit/i.test(query.trim())
                ? "commit"
                : null;
      expect(work.statements.map(plannerStep).filter((step) => step !== null)).toEqual([
        "plan",
        "sweep",
        "restore",
        "commit",
      ]);

      const [counts] = await session.query<{
        completed_count: number;
        pending_count: number;
        leased_count: number;
      }>(
        `SELECT count(*) FILTER (WHERE result IN ('completed', 'processed'))::int AS completed_count,
                count(*) FILTER (WHERE result = 'pending')::int AS pending_count,
                count(*) FILTER (WHERE result = 'leased')::int AS leased_count
           FROM runtime_signal_receipts
          WHERE runtime_id = $1`,
        [f.runtimeId],
      );
      const [retention] = await session.db
        .select()
        .from(runtimeSignalReceiptRetention)
        .where(eq(runtimeSignalReceiptRetention.runtimeId, f.runtimeId));
      expect(counts).toEqual({ completed_count: 10_000, pending_count: 1, leased_count: 1 });
      expect(retention?.completedCount).toBe(10_000);
      expect(
        await session.db
          .select({ signalId: runtimeSignalReceipts.signalId })
          .from(runtimeSignalReceipts)
          .where(
            and(
              eq(runtimeSignalReceipts.runtimeId, f.runtimeId),
              eq(runtimeSignalReceipts.signalId, signalId),
            ),
          ),
      ).toHaveLength(1);
    },
  );
});

const SOCKET_BASELINE_CASES = [
  "AgentStateChanged working→idle",
  "AgentStateChanged working→idle pending input",
  "AgentStateChanged idle→working",
  "AgentExited",
  "AgentStateChanged non-live→working",
  "AgentStateChanged live→working",
  "AgentStateChanged live→working local viewer",
  "ClaudeUsageReport",
  "CodexUsageReport",
  "ClaudeUsageReport local viewer",
  "CodexUsageReport local viewer",
  "ActiveAgents",
  "ContextLength local viewer",
  "WorktreeChanged",
  "InputSent",
  "AgentSpawned",
  "ExternalMcpCall",
  "ContextLength",
  "TokenUsage",
  "AgentResponseDelta",
] as const;
type SocketBaselineCase = (typeof SOCKET_BASELINE_CASES)[number];
type DriverTrace = ReturnType<typeof instrumentPostgresPool>;
/** Label suffix of a load pass's pending-input stages. */
const PASS_INPUT_STAGES = "/pending-input-stages";
/** Fold a pass's pending-input stages back into its pass. */
const passStageOwner = <T extends { label?: string }>(entry: T): T => {
  const at = entry.label?.indexOf(PASS_INPUT_STAGES) ?? -1;
  if (entry.label === undefined || at < 0) return entry;
  return { ...entry, label: entry.label.slice(0, at) };
};
const isAuthorityLockCap = (query: string) => /set_config\('lock_timeout',\s*CASE/.test(query);
const authorityCapCount = (queries: readonly { sql: string }[]) =>
  queries.filter((query) => isAuthorityLockCap(query.sql)).length;

const taskPauseGuardCounts = (queries: readonly { sql: string; transaction: number | null }[]) => {
  const applicability = queries.filter(
    (q) => q.sql.startsWith("SELECT (") && q.sql.includes("WITH RECURSIVE applicable"),
  );
  return {
    applicability: applicability.length,
    advisory: applicability.filter((q) => q.transaction === null).length,
    discovery: queries.filter((q) => q.sql.startsWith("WITH RECURSIVE applicable")).length,
    taskLocks: queries.filter((q) =>
      q.sql.startsWith('select "id" from "tasks" where "tasks"."id" in'),
    ).length,
    stateLocks: queries.filter((q) => q.sql.startsWith('select "task_id" from "task_states"'))
      .length,
    stopBatches: queries.filter((q) => q.sql.includes("requested_pause_stop")).length,
    ownerBatches: queries.filter((q) => q.sql.includes("requested_pause_owner")).length,
    stopReads: queries.filter(
      (q) =>
        q.sql.includes(' from "task_effects" where ') &&
        q.sql.includes("->'taskPause' IS NOT NULL") &&
        !q.sql.includes("requested_pause_stop"),
    ).length,
  };
};

// A counts driver calls issued when the server sends ACK. B joins the task
// lane, cursor writer and background work. Cold frames include the agent-to-task
// cache miss. ACK ceilings include possible prefix-writer overlap; joined lanes are exact.
// Telemetry has no ACK; report its transaction separately.
type BaselineTriple = readonly [number, number, number];
const SOCKET_BASELINE_LIMITS: Record<
  SocketBaselineCase,
  {
    ack: BaselineTriple | null;
    lane: BaselineTriple;
    gateCaps: BaselineTriple;
    ackCheckouts: BaselineTriple | null;
    laneCheckouts: BaselineTriple;
    transaction: BaselineTriple;
    publication: BaselineTriple;
    begin: BaselineTriple;
    drain: BaselineTriple;
    drainCheckouts: BaselineTriple;
    drainBegin: BaselineTriple;
  }
> = {
  // Measured cold / warm / replay limits; non-live warm includes a stale-hint retry.
  // AgentStateChanged reuses the task/state/agent witness in every receipt pause savepoint.
  // ACK ceilings retain the bounded prefix-writer overlap and add only exact
  // pre-ACK pause-owner work; joined lanes and root checkout/transaction counts stay exact.
  // Frames carry `task.agentSlice` status and usage as an `agentPatch`, which
  // costs two reads per agent-part publish (status with token usage, then
  // context lengths) instead of a client refetch of the whole slice. A cold
  // case starts with no resident entity, so it also pays the fill and the
  // notification reconcile of a first capture. A repeated usage report that
  // changes nothing publishes no frame.
  "AgentStateChanged working→idle": {
    gateCaps: [2, 2, 1],
    ack: [43, 40, 7],
    lane: [38, 36, 7],
    ackCheckouts: [6, 4, 1],
    laneCheckouts: [5, 4, 1],
    transaction: [35, 34, 7],
    publication: [0, 0, 0],
    begin: [2, 2, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  "AgentStateChanged non-live→working": {
    gateCaps: [3, 4, 1],
    // +1 statement: transaction-local JIT disable at runtime-lock admission.
    ack: [31, 44, 7],
    lane: [44, 56, 7],
    ackCheckouts: [4, 4, 1],
    laneCheckouts: [6, 6, 1],
    transaction: [41, 54, 7],
    publication: [0, 0, 0],
    begin: [3, 4, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  "AgentStateChanged live→working": {
    gateCaps: [2, 2, 1],
    ack: [16, 15, 7],
    lane: [23, 22, 7],
    ackCheckouts: [4, 3, 1],
    laneCheckouts: [4, 3, 1],
    transaction: [21, 21, 7],
    publication: [0, 0, 0],
    begin: [2, 2, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  "AgentStateChanged live→working local viewer": {
    gateCaps: [2, 2, 1],
    ack: [16, 15, 7],
    lane: [26, 25, 7],
    ackCheckouts: [4, 3, 1],
    laneCheckouts: [5, 4, 1],
    transaction: [24, 24, 7],
    publication: [0, 0, 0],
    begin: [3, 3, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  ClaudeUsageReport: {
    gateCaps: [1, 1, 1],
    ack: [8, 8, 7],
    lane: [8, 8, 7],
    ackCheckouts: [1, 1, 1],
    laneCheckouts: [1, 1, 1],
    transaction: [8, 8, 7],
    publication: [0, 0, 0],
    begin: [1, 1, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  CodexUsageReport: {
    gateCaps: [1, 1, 1],
    ack: [8, 8, 7],
    lane: [8, 8, 7],
    ackCheckouts: [1, 1, 1],
    laneCheckouts: [1, 1, 1],
    transaction: [8, 8, 7],
    publication: [0, 0, 0],
    begin: [1, 1, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  "ClaudeUsageReport local viewer": {
    gateCaps: [1, 1, 1],
    ack: [12, 12, 7],
    lane: [12, 12, 7],
    ackCheckouts: [2, 2, 1],
    laneCheckouts: [2, 2, 1],
    transaction: [12, 12, 7],
    publication: [0, 0, 0],
    begin: [2, 2, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  "CodexUsageReport local viewer": {
    gateCaps: [1, 1, 1],
    ack: [12, 12, 7],
    lane: [12, 12, 7],
    ackCheckouts: [2, 2, 1],
    laneCheckouts: [2, 2, 1],
    transaction: [12, 12, 7],
    publication: [0, 0, 0],
    begin: [2, 2, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  // Observed processes bypass admission: no post-snapshot occupancy count.
  ActiveAgents: {
    gateCaps: [3, 3, 1],
    ack: null,
    // +1 statement: transaction-local JIT disable at runtime-lock admission.
    // Accepted readiness also upserts the independent service wakeup.
    // Replayed snapshots roll back without installing readiness.
    lane: [40, 40, 15],
    ackCheckouts: null,
    laneCheckouts: [9, 9, 1],
    transaction: [34, 34, 15],
    publication: [0, 0, 0],
    begin: [3, 3, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  "ContextLength local viewer": {
    gateCaps: [1, 1, 1],
    ack: null,
    lane: [22, 15, 15],
    ackCheckouts: null,
    laneCheckouts: [6, 3, 3],
    transaction: [20, 15, 15],
    publication: [0, 0, 0],
    begin: [4, 3, 3],
    drain: [14, 8, 8],
    drainCheckouts: [4, 2, 2],
    drainBegin: [3, 2, 2],
  },
  // The queued input is claimed and sent before the ACK, including the removal fence.
  "AgentStateChanged working→idle pending input": {
    gateCaps: [4, 4, 1],
    ack: [63, 61, 7],
    lane: [63, 61, 7],
    ackCheckouts: [8, 7, 1],
    laneCheckouts: [8, 7, 1],
    transaction: [59, 58, 7],
    publication: [0, 0, 0],
    begin: [4, 4, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  "AgentStateChanged idle→working": {
    gateCaps: [2, 2, 1],
    ack: [29, 27, 7],
    lane: [39, 36, 7],
    ackCheckouts: [4, 3, 1],
    laneCheckouts: [6, 5, 1],
    transaction: [36, 34, 7],
    publication: [0, 0, 0],
    begin: [3, 3, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  // A worker exit arms the durable exit follow-up; warm respawns under a fresh incarnation.
  // The cursor advance and postcommit card reads belong to lane transactions.
  // Transaction-local publication registration leaves no socket publication work.
  // Process release adds one post-commit slot-wake transaction: BEGIN, runtime/clock, FIFO scan, COMMIT.
  AgentExited: {
    gateCaps: [2, 2, 1],
    // Three owner-locked reads: exact prior exit, retirement witness, captured pass ids.
    ack: [51, 49, 7],
    // +1 cold/warm lane statement: the slot wake's default-ceiling occupancy count.
    // The receipt scans once for dispatched stops matching the exact exited process.
    lane: [54, 52, 7],
    ackCheckouts: [3, 2, 1],
    laneCheckouts: [5, 4, 1],
    transaction: [52, 51, 7],
    publication: [0, 0, 0],
    begin: [3, 3, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  WorktreeChanged: {
    gateCaps: [2, 2, 1],
    ack: [19, 17, 7],
    lane: [24, 22, 7],
    ackCheckouts: [3, 2, 1],
    laneCheckouts: [3, 2, 1],
    transaction: [23, 22, 7],
    publication: [0, 0, 0],
    begin: [2, 2, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  InputSent: {
    gateCaps: [1, 1, 1],
    ack: [11, 10, 7],
    lane: [11, 10, 7],
    ackCheckouts: [2, 1, 1],
    laneCheckouts: [2, 1, 1],
    transaction: [10, 10, 7],
    publication: [0, 0, 0],
    begin: [1, 1, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  // A committed AgentSpawned drains held input post-commit: one read on its own checkout.
  // Its transaction also reads the incarnation's held runtime_input effects.
  AgentSpawned: {
    gateCaps: [2, 2, 1],
    ack: [39, 33, 7],
    lane: [37, 33, 7],
    ackCheckouts: [5, 4, 1],
    laneCheckouts: [5, 4, 1],
    transaction: [35, 32, 7],
    publication: [0, 0, 0],
    begin: [3, 3, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  ExternalMcpCall: {
    gateCaps: [1, 1, 1],
    ack: [11, 10, 7],
    lane: [17, 15, 7],
    ackCheckouts: [2, 1, 1],
    laneCheckouts: [3, 2, 1],
    transaction: [10, 10, 7],
    publication: [6, 5, 0],
    begin: [2, 2, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  ContextLength: {
    gateCaps: [1, 1, 1],
    ack: null,
    lane: [15, 12, 12],
    ackCheckouts: null,
    laneCheckouts: [3, 2, 2],
    transaction: [14, 12, 12],
    publication: [0, 0, 0],
    begin: [2, 2, 2],
    drain: [7, 5, 5],
    drainCheckouts: [1, 1, 1],
    drainBegin: [1, 1, 1],
  },
  TokenUsage: {
    gateCaps: [1, 1, 1],
    ack: null,
    lane: [8, 7, 7],
    ackCheckouts: null,
    laneCheckouts: [2, 1, 1],
    transaction: [7, 7, 7],
    publication: [0, 0, 0],
    begin: [1, 1, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
  AgentResponseDelta: {
    gateCaps: [1, 1, 1],
    ack: null,
    lane: [8, 7, 7],
    ackCheckouts: null,
    laneCheckouts: [2, 1, 1],
    transaction: [7, 7, 7],
    publication: [0, 0, 0],
    begin: [1, 1, 1],
    drain: [0, 0, 0],
    drainCheckouts: [0, 0, 0],
    drainBegin: [0, 0, 0],
  },
};

type DriverCounts = ReturnType<typeof driverCounts>;
interface FollowupBaseline {
  /** Quiescence jobs claimed for the task. */
  claimed: number;
  /** Quiescence window: claim, policy reads, effects and completion. */
  counts: DriverCounts;
  /** Socket-free effect drain after an exit (the durable exit follow-up). */
  effects: { claimed: number; counts: DriverCounts } | null;
}
const followupCounts = (
  total: number,
  checkouts: number,
  begin: number,
  savepoint = 0,
): DriverCounts => ({
  total,
  checkouts,
  begin,
  commit: begin,
  rollback: 0,
  savepoint,
  release: savepoint,
});
/** Cold / warm / replay follow-up windows of the cases added with the scheduler budgets. */
const SOCKET_FOLLOWUP_BASELINE: Partial<
  Record<SocketBaselineCase, readonly [FollowupBaseline, FollowupBaseline, FollowupBaseline]>
> = {
  "AgentStateChanged working→idle pending input": [
    { claimed: 1, counts: followupCounts(27, 7, 3), effects: null },
    { claimed: 1, counts: followupCounts(27, 7, 3), effects: null },
    { claimed: 0, counts: followupCounts(5, 1, 1), effects: null },
  ],
  "AgentStateChanged idle→working": [
    { claimed: 0, counts: followupCounts(5, 1, 1), effects: null },
    { claimed: 0, counts: followupCounts(5, 1, 1), effects: null },
    { claimed: 0, counts: followupCounts(5, 1, 1), effects: null },
  ],
  // The exit re-arms task quiescence; the effect drain runs the exit follow-up once.
  AgentExited: [
    {
      claimed: 1,
      counts: followupCounts(20, 6, 2),
      effects: { claimed: 1, counts: followupCounts(20, 6, 1) },
    },
    {
      claimed: 1,
      counts: followupCounts(20, 6, 2),
      effects: { claimed: 1, counts: followupCounts(20, 6, 1) },
    },
    {
      claimed: 1,
      counts: followupCounts(20, 6, 2),
      effects: { claimed: 0, counts: followupCounts(2, 2, 0) },
    },
  ],
};

function driverCounts(queries: DriverTrace["queries"], checkouts?: DriverTrace["checkouts"]) {
  return {
    total: queries.length,
    ...(checkouts ? { checkouts: checkouts.length } : {}),
    begin: queries.filter((q) => q.kind === "begin").length,
    commit: queries.filter((q) => q.kind === "commit").length,
    rollback: queries.filter((q) => q.kind === "rollback").length,
    savepoint: queries.filter((q) => q.kind === "savepoint").length,
    release: queries.filter((q) => q.kind === "release").length,
  };
}

interface SocketBaselineRow {
  type: SocketBaselineCase;
  phase: string;
  ack: DriverCounts | null;
  lane: DriverCounts;
  transaction: DriverCounts;
  telemetryDrain: DriverCounts;
  followup: FollowupBaseline;
}

function runtimeSignalsMarkdown(rows: SocketBaselineRow[]): string {
  const groups = new Map<string, SocketBaselineRow[]>();
  for (const row of rows) {
    const key = `${row.type}\u0000${row.phase}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const counts = (values: (DriverCounts | null)[]) => {
    const present = values.filter((v): v is DriverCounts => v !== null);
    if (!present.length) return "—";
    return `${valueRange(present.map((v) => v.total))} / ${valueRange(present.map((v) => v.begin))} · ${valueRange(present.map((v) => v.checkouts ?? 0))}`;
  };
  const lines = [
    "## Runtime signals",
    "",
    "Generated by `runtime-signal-receipts.postgres.test.ts` (`SOCKET_BASELINE_CASES`): one frame",
    "through the real socket per phase. `cold` misses the agent-to-task cache, `warm` hits it, `replay`",
    "re-sends the warm frame. `ack` is counted when the server sends the ACK, `lane` after the task lane,",
    "cursor writer and background work join. `follow-up` is the task-quiescence window plus, after an",
    "exit, the socket-free effect drain. Cells are `statements / transactions · checkouts`, `min–max`",
    "over the runs. Limits: `SOCKET_BASELINE_LIMITS`, `SOCKET_FOLLOWUP_BASELINE`.",
    "",
    "| signal | phase | runs | ack | lane | follow-up (quiescence) | follow-up (exit effects) |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const list of groups.values()) {
    const head = must(list.at(-1), "signal row");
    lines.push(
      `| ${head.type} | ${head.phase} | ${String(list.length)} | ${counts(list.map((r) => r.ack))} | ${counts(list.map((r) => r.lane))} | ${counts(list.map((r) => r.followup.counts))} | ${counts(list.map((r) => r.followup.effects?.counts ?? null))} |`,
    );
  }
  return lines.join("\n");
}

it("keeps a transaction straddling the resolved boundary with its opening owner", () => {
  const query = (
    kind: DriverTrace["queries"][number]["kind"],
    transaction: number | null,
    label: string,
  ): DriverTrace["queries"][number] => ({
    sql: kind,
    kind,
    transaction,
    label,
    client: 1,
    issuedAt: 0,
  });
  const queries = [
    query("begin", 1, "chat#0"),
    query("statement", 1, "chat#0"),
    query("statement", 1, "pass#0"),
    query("commit", 1, "runtime/other"),
    query("statement", null, "chat#1"),
    query("begin", 2, "pass#0"),
    query("statement", 2, "pass#0"),
    query("commit", 2, "pass#0"),
  ];
  const checkouts = [
    { issuedAt: 0, label: "chat#0" },
    { issuedAt: 1, label: "pass#0" },
  ];
  const { buckets, instances } = attributeSqlLoadWindow(queries, checkouts, 2, 1);
  expect(Object.fromEntries(buckets)).toEqual({
    chat: { statements: 4, transactions: 1, checkouts: 1 },
    trailing: { statements: 4, transactions: 1, checkouts: 1 },
  });
  expect(Object.fromEntries(instances)).toEqual({
    "chat#0": { statements: 4, transactions: 1, checkouts: 1 },
  });
  expect([...buckets.values()].reduce((n, b) => n + b.statements, 0)).toBe(queries.length);
  expect([...buckets.values()].reduce((n, b) => n + b.checkouts, 0)).toBe(checkouts.length);
  expect(() => attributeSqlLoadWindow(queries.slice(1), checkouts, 1, 1)).toThrow(
    "no recorded BEGIN origin",
  );
});

it("calibrates concurrent gates with sample SD and upward rounding", () => {
  expect(calibrateConcurrentBudget([99, 100, 101], "p95")).toMatchObject({
    n: 3,
    mean: 100,
    max: 101,
    sd: 1,
    stable: true,
    ceiling: 104,
  });
  const means = calibrateConcurrentBudget([20, 20.0001, 20.0002], "mean");
  expect(means.ceiling).toBe(20.0005);
  expect(means.samples).toEqual([20, 20.0001, 20.0002]);
  expect(
    calibrateConcurrentBudget(
      Array.from({ length: 12 }, () => 9.02),
      "mean",
    ),
  ).toMatchObject({
    sd: 0,
    ceiling: 9.02,
  });
});

it("reports compact SQL-family deltas using transaction origins and marks new families", () => {
  const q = (sql: string, transaction: number | null, label = "chat#1"): SqlQuery => ({
    sql,
    transaction,
    label,
    kind: sql === "begin" ? "begin" : sql === "commit" ? "commit" : "statement",
    client: 1,
    issuedAt: 0,
  });
  const queries = [
    q("begin", 1),
    q("select * from tasks", 1),
    q("select * from tasks", 1),
    q("commit", 1),
    q("begin", 2, "pass#1"),
    q("select * from tasks", 2),
    q("commit", 2),
  ];
  const baseline = [
    { sql: "begin", count: 1 },
    { sql: "select * from tasks", count: 1 },
    { sql: "commit", count: 1 },
  ];
  const table = formatSqlFamilyDeltas(queries, queries.length, baseline, 1, 1);
  expect(table).toContain("1.0000 | 2.0000 | 1.0000 | select tasks");
  expect(table).toContain("TOTAL 3.0000 | 4.0000");
  const fresh = Array.from({ length: 20 }, (_, i) =>
    q(`select * from family_${String.fromCharCode(97 + i)}`, null),
  );
  const compact = formatSqlFamilyDeltas(fresh, fresh.length, [], 1, 1);
  expect(compact.split("\n").length).toBeLessThanOrEqual(15);
  expect(compact).toContain("NEW shape select family_");
  expect(compact).toContain("8 additional changed families");
});

it("bounds over-budget sample families and preserves BEGIN ownership", () => {
  const queries: SqlQuery[] = [];
  for (let sample = 0; sample < 7; sample++) {
    for (let index = 0; index < 22; index++) {
      const sql =
        index === 0 ? "begin" : `select ${String.fromCharCode(97 + index)} ${"x".repeat(300)}`;
      queries.push({
        sql,
        transaction: sample + 1,
        label: index === 0 ? `signal:InputSent#${sample}` : "runtime/other",
        kind: index === 0 ? "begin" : "statement",
        client: 1,
        issuedAt: 0,
      });
    }
  }
  const report = overBudgetSampleFamilies(queries, queries.length, "signal:InputSent", 9.02);
  expect(report).toMatchObject({ sampleCount: 7, omittedSamples: 2 });
  expect(report.samples).toHaveLength(5);
  expect(report.samples[0]).toMatchObject({ statements: 22, omittedFamilies: 7 });
  expect(report.samples[0]?.families).toHaveLength(15);
  expect(report.samples[0]?.families.every((family) => family.sql.length <= 241)).toBe(true);
  expect(overBudgetSampleFamilies(queries, 0, "signal:InputSent", 9.02).samples).toEqual([]);
  expect(overBudgetSampleFamilies(queries, queries.length, "chat", 9.02).samples).toEqual([]);
});

it("charges only proven rolled-back chat delivery contention with bounded recovery", () => {
  let id = 0;
  const query = (sql: string, transaction: number | null, errorCode?: string): SqlQuery => ({
    sql,
    transaction,
    client: 1,
    issuedAt: id++,
    label: "chat#0",
    kind: sql === "begin" || sql === "commit" || sql === "rollback" ? sql : "statement",
    ...(errorCode ? { error: "localized driver error", errorCode } : {}),
  });
  const cap = "SELECT set_config('lock_timeout', CASE";
  const claim = 'update "pending_agent_inputs" set "dispatch_claimed_at" = date_trunc';
  const clear =
    'update "pending_agent_inputs" set "dispatch_claimed_at" = $1, "delivery_attempt_id" = $2, "sent_spawn_incarnation_id" = $3';
  const tx = (transaction: number, sql: string[], end = "commit") => [
    query("begin", transaction),
    ...sql.map((s) => query(s, transaction)),
    query(end, transaction),
  ];
  const admission = tx(1, [cap, 'select "id", "inbox_delivery_id" from "tasks"']);
  const failure = must(admission[2], "failed admission task lock");
  failure.error = "localized driver error";
  failure.errorCode = "55P03";
  must(admission.at(-1), "rollback").sql = "rollback";
  must(admission.at(-1), "rollback").kind = "rollback";
  expect(chatContentionCost(admission, admission.length).get("chat#0")).toBe(3);
  for (const code of [undefined, "23505"]) {
    expect(
      chatContentionCost(
        admission.map((q) => ({ ...q, errorCode: code })),
        admission.length,
      ).size,
    ).toBe(0);
  }
  expect(chatContentionCost(admission.slice(0, -1), admission.length).size).toBe(0);
  const savepoint = admission.map((q) => ({ ...q }));
  must(savepoint.at(-1), "savepoint rollback").sql = "rollback to savepoint attempt";
  expect(chatContentionCost(savepoint, savepoint.length).size).toBe(0);
  const unrelated = admission.map((q) => ({
    ...q,
    sql: q.sql.replace('"inbox_delivery_id"', '"other"'),
  }));
  expect(chatContentionCost(unrelated, unrelated.length).size).toBe(0);
  const excess = Array.from({ length: 4 }, (_, index) =>
    admission.map((q) => ({ ...q, transaction: index + 1 })),
  ).flat();
  expect(() => chatContentionCost(excess, excess.length)).toThrow("admission retries");
  const oversized = [
    ...admission.slice(0, -1),
    ...Array.from({ length: 8 }, () => query("select extra", 1)),
    must(admission.at(-1), "root rollback"),
  ];
  expect(() => chatContentionCost(oversized, oversized.length)).toThrow(
    "failed delivery transaction",
  );
  expect(chatContentionCost(admission, 0).size).toBe(0);
  expect(
    chatContentionCost(
      admission.map((q) => ({ ...q, label: "pass#0" })),
      admission.length,
    ).size,
  ).toBe(0);
  const final = tx(3, [cap, 'select "id" from "tasks"'], "rollback");
  Object.assign(must(final[2], "final lock"), { error: "deadlock", errorCode: "40P01" });
  const rows = [
    query("SELECT c.id FROM pending_agent_inputs", null),
    ...tx(2, [cap, claim]),
    ...final,
    ...tx(4, [clear]),
    query("SELECT c.id FROM pending_agent_inputs", null),
    ...tx(5, [cap, claim]),
  ];
  // Failed fence 3 + duplicate claim 3 + cleanup 3 + repeated preflight 1.
  expect(chatContentionCost(rows, rows.length).get("chat#0")).toBe(10);
  const closed = attributeSqlLoadWindow(rows, [], rows.length, 0);
  expect(closed.buckets.get("chat")?.statements).toBe(rows.length);
  expect(() => chatContentionCost([...rows, ...tx(6, [clear])], rows.length + 3)).toThrow(
    "exact claim clear",
  );
  expect(() => chatContentionCost([...rows, ...tx(7, [claim])], rows.length + 3)).toThrow(
    "original and recovered claim",
  );
  expect(() =>
    chatContentionCost([...rows, ...final.map((q) => ({ ...q, transaction: 8 }))], rows.length + 4),
  ).toThrow("final-fence recovery");
  expect(
    chatContentionCost(
      rows.map((q) => ({
        ...q,
        label: q.kind === "begin" || q.transaction === null ? q.label : "runtime/other",
      })),
      rows.length,
    ).size,
  ).toBe(1);
});

it("fails calibration closed on unstable, near-zero or invalid samples", () => {
  expect(calibrateConcurrentBudget([80, 100, 120], "mean")).toMatchObject({
    stable: false,
    ceiling: null,
  });
  expect(calibrateConcurrentBudget([0, 0, 1], "p95")).toMatchObject({
    tolerance: 1,
    stable: false,
    ceiling: null,
  });
  expect(calibrateConcurrentBudget([0, 0, 0], "p95").ceiling).toBe(0);
  for (const samples of [[], [1, 2], [1, 2, NaN], [1, 2, -1], [1, 2, Infinity]])
    expect(() => calibrateConcurrentBudget(samples, "mean")).toThrow("Calibration requires");
});

it("reproduces frozen concurrent pins from every calibration sample", () => {
  const data = JSON.parse(
    readFileSync(new URL("./runtime-load-calibration.json", import.meta.url), "utf8"),
  ) as {
    reconciled: boolean;
    runs: {
      id: string;
      mode: "normal" | "diag";
      environment?: "baseline" | "ci-shared" | "ci-coloaded";
      metrics: Record<string, number>;
    }[];
    normal: Record<string, { kind: "mean" | "p95"; values: number[] }>;
    diag: Record<string, { kind: "mean" | "p95"; values: number[] }>;
    excludedCohort: { file: string; decision: string; runs: string[] };
    coLoaded: {
      normal: Record<string, { kind: "mean" | "p95"; values: number[] }>;
      diag: Record<string, { kind: "mean" | "p95"; values: number[] }>;
    };
    ci: {
      normal: Record<string, { kind: "mean" | "p95"; values: number[] }>;
      diag: Record<string, { kind: "mean" | "p95"; values: number[] }>;
    };
  };
  expect(data.reconciled).toBe(true);
  expect(new Set(data.runs.map((run) => run.id)).size).toBe(data.runs.length);
  // Exact owner-family regressions pin these fixed costs independently of
  // the frozen samples: StateChanged seven, chat four, candidate task roots thirty.
  const fixedPauseOwnerCost: Readonly<Record<string, number>> = {
    chat: 4,
    "signal:AgentStateChanged": 7,
  };
  const fixedCandidateOwnerCost = 30;
  const pins: Record<string, number> = Object.fromEntries([
    [
      "bucket.signal:WorktreeChanged",
      must(RUNTIME_LOAD_N100_BUDGETS.buckets["signal:WorktreeChanged"], "worktree bucket"),
    ],
    ...Object.entries(RUNTIME_LOAD_N100_BUDGETS.perOp).map(
      // Creator-private ingress, the chat's delivered-framing transcript row
      // and exact pause-owner work are fixed, not variance.
      ([op, pin]) =>
        [
          `operation.${op}.mean`,
          pin - (op === "chat" ? 2 : 0) - (fixedPauseOwnerCost[op] ?? 0),
        ] as const,
    ),
    ...Object.entries(SCHEDULER_DEMAND_LOAD_BUDGETS.pass).map(
      // Slot wake and one decision per known task owner are separately guarded.
      ([metric, pin]) =>
        [
          `scheduler.${metric}`,
          pin - (metric === "p95" ? 4 + fixedCandidateOwnerCost : 0),
        ] as const,
    ),
    // The calibrated peak references are diagnostic.
    ["scheduler.checkoutP95", SCHEDULER_DEMAND_LOAD_BUDGETS.diagnostics.passCheckoutP95],
    ["scheduler.transactionP95", SCHEDULER_DEMAND_LOAD_BUDGETS.diagnostics.passTransactionP95],
  ]);
  const strata = {
    "baseline-normal": data.normal,
    "baseline-diag": data.diag,
    "ci-normal": data.ci.normal,
    "ci-diag": data.ci.diag,
    "ci-coloaded-normal": data.coLoaded.normal,
    "ci-coloaded-diag": data.coLoaded.diag,
  };
  const excluded = JSON.parse(
    readFileSync(new URL(data.excludedCohort.file, import.meta.url), "utf8"),
  ) as {
    exclusionDecision: string;
    pins: null;
    runs: { id: string; mode: "normal" | "diag"; metrics: Record<string, number> }[];
    strata: Record<string, Record<string, { stable: boolean }>>;
  };
  expect(excluded.exclusionDecision).toBe(data.excludedCohort.decision);
  expect(excluded.pins).toBeNull();
  expect(excluded.runs.map((run) => run.id)).toEqual(data.excludedCohort.runs);
  expect(new Set(excluded.runs.map((run) => run.id)).size).toBe(excluded.runs.length);
  expect(excluded.runs.some((run) => data.runs.some((eligible) => eligible.id === run.id))).toBe(
    false,
  );
  let failedGuard = false;
  for (const mode of ["normal", "diag"] as const) {
    for (const [name, metric] of Object.entries(data.normal)) {
      const calculated = calibrateConcurrentBudget(
        excluded.runs
          .filter((run) => run.mode === mode)
          .map((run) => must(run.metrics[name], name)),
        metric.kind,
      );
      expect(calculated.stable).toBe(
        must(excluded.strata[`ci-coloaded-${mode}`]?.[name], name).stable,
      );
      failedGuard ||= !calculated.stable;
    }
  }
  expect(failedGuard).toBe(true);
  for (const metrics of Object.values(strata))
    expect(Object.keys(metrics).sort()).toEqual(Object.keys(pins).sort());
  for (const run of data.runs) {
    const environment = run.environment ?? "baseline";
    const prefix =
      environment === "ci-coloaded"
        ? "ci-coloaded"
        : environment === "ci-shared"
          ? "ci"
          : "baseline";
    expect(Object.keys(strata)).toContain(`${prefix}-${run.mode}`);
    expect(Object.keys(run.metrics).sort()).toEqual(Object.keys(pins).sort());
  }
  for (const name of Object.keys(pins)) {
    const ceilings: number[] = [];
    for (const [stratum, metrics] of Object.entries(strata)) {
      const metric = must(metrics[name], name);
      const environment = stratum.startsWith("ci-coloaded-")
        ? "ci-coloaded"
        : stratum.startsWith("ci-")
          ? "ci-shared"
          : "baseline";
      const mode = stratum.endsWith("-diag") ? "diag" : "normal";
      expect(metric.values).toEqual(
        data.runs
          .filter((run) => (run.environment ?? "baseline") === environment && run.mode === mode)
          .map((run) => run.metrics[name]),
      );
      expect(metric.kind).toBe(must(data.normal[name], name).kind);
      const calibrated = calibrateConcurrentBudget(metric.values, metric.kind);
      expect(calibrated.stable, `${name}/${stratum}`).toBe(true);
      ceilings.push(must(calibrated.ceiling, name));
    }
    expect(Math.max(...ceilings), name).toBe(pins[name]);
  }
});

// Each socket scenario owns a fresh pool even though the database spans cases.
// Register the drain before seeding, and join the server before closing its DB.
function socketCase(env: PostgresTestEnv) {
  const pool = env.pool(20);
  let stop: (() => Promise<void>) | undefined;
  async function close() {
    const shutdown = stop;
    stop = undefined;
    await runPostgresCleanup([
      () => shutdown?.(),
      flushBackgroundWork,
      resetRuntimeConnectionsForTests,
      () => {
        setTestDb(null);
      },
      () => closePool(pool),
    ]);
  }
  onTestFinished(close);
  return {
    pool,
    onClose: (shutdown: () => Promise<void>) => {
      stop = shutdown;
    },
  };
}

describePostgres("runtime socket SQL round-trip baseline", () => {
  let env: PostgresTestEnv;
  const socketBaselineRows: SocketBaselineRow[] = [];
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "runtime-socket-counts", schema: { kind: "app" } });
  }, 120_000);
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
    const out = process.env.UNC_SQL_BUDGET_BASELINE;
    if (!out) return;
    const rows = accumulateSqlBudgetRuns<SocketBaselineRow>(
      `${out}.runtime-signals.runs.jsonl`,
      socketBaselineRows,
    );
    if (rows.length) writeSqlBudgetSection(out, "runtime-signals", runtimeSignalsMarkdown(rows));
  });

  it("owns operation rejections immediately and joins outstanding work before teardown", async () => {
    const operations = new LoadOperations();
    const parked = Promise.withResolvers<undefined>();
    const first = new Error("runtime session superseded");
    const later = new Error("later failure");
    let finished = false;
    operations.track(
      parked.promise.then(() => {
        finished = true;
      }),
    );
    operations.track(Promise.reject(first));
    await operations.failed;
    expect(() => {
      operations.throwIfFailed();
    }).toThrow(first);
    let drained = false;
    const cleanup = operations.settle().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(finished).toBe(false);
    operations.track(Promise.reject(later));
    parked.resolve(undefined);
    await cleanup;
    expect(drained).toBe(true);
    expect(finished).toBe(true);
    expect(() => {
      operations.throwIfFailed();
    }).toThrow(first);
  });

  it("charges pool and checked-out queries once and preserves promise/callback failures", async () => {
    const pool = env.pool(2);
    const tag = vi.fn((query: string) => (query === "BEGIN" ? "transaction source" : undefined));
    const trace = instrumentPostgresPool(pool, { latencyMs: 10, tag });
    trace.start();
    expect((await pool.query<{ value: number }>("SELECT 1 AS value")).rows).toEqual([{ value: 1 }]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SAVEPOINT instrumented");
      await expect(client.query("SELECT missing_counter_column")).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT instrumented");
      await client.query("RELEASE SAVEPOINT instrumented");
      await new Promise<void>((resolve, reject) => {
        client.query<{ value: number }>(
          { text: "SELECT $1::int AS value", values: [2] },
          (error: Error | null, result) => {
            if (error) {
              reject(error);
              return;
            }
            expect(result.rows).toEqual([{ value: 2 }]);
            resolve();
          },
        );
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expectPostgresPoolEvictions(pool, "42703", 1);
    await new Promise<void>((resolve) => {
      pool.query("SELECT missing_callback_column", (error: Error) => {
        expect(error).toBeInstanceOf(Error);
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      pool.connect((error, client, release) => {
        if (error) {
          reject(error);
          return;
        }
        expect(client).toBeDefined();
        release();
        resolve();
      });
    });
    trace.stop();
    expect(trace.checkouts).toHaveLength(4);
    expect(tag).toHaveBeenCalledTimes(9);
    expect(tag.mock.calls.map(([query]) => query)).toEqual(trace.queries.map((query) => query.sql));
    expect(trace.queries.filter((query) => query.tag !== undefined)).toMatchObject([
      { kind: "begin", tag: "transaction source" },
    ]);
    expect(new Set(trace.queries.map((query) => query.client))).toHaveLength(1);
    expect(driverCounts(trace.queries)).toEqual({
      total: 9,
      begin: 1,
      commit: 1,
      rollback: 1,
      savepoint: 1,
      release: 1,
    });
    expect(new Set(trace.queries.slice(1, 8).map((q) => q.transaction))).toHaveLength(1);
    expect(trace.queries[0]?.transaction).toBeNull();
    expect(trace.queries[8]?.transaction).toBeNull();
    expect(trace.queries.filter((query) => query.error).map((query) => query.errorCode)).toEqual([
      "42703",
      "42703",
    ]);
    expect(() => instrumentPostgresPool(pool)).toThrow("already instrumented");
    await pool.query("SELECT 3");
    expect(trace.queries).toHaveLength(9);
    expect(trace.checkouts).toHaveLength(4);
    trace.start();
    expect(trace.queries).toEqual([]);
    expect(trace.checkouts).toEqual([]);
    await pool.query("SELECT 4");
    expect(trace.checkouts).toHaveLength(1);
    trace.stop();
  });

  it.each(["promise query", "callback query", "callback checkout"] as const)(
    "retains requester attribution for a queued %s released by another operation",
    async (overload) => {
      const pool = env.pool(1);
      const observed: string[] = [];
      const trace = instrumentPostgresPool(pool, {
        label: sqlPhaseLabel,
        tag: () => sqlPhaseLabel(),
        observe: (event) => {
          if (event.type === "query-start") observed.push(event.query?.label ?? "missing");
        },
      });
      const held = await pool.connect();
      const holderState = { released: false };
      try {
        trace.start();
        const pending = inSqlPhase("signal-owner", () => {
          if (overload === "promise query") return pool.query("SELECT 1").then(() => undefined);
          return new Promise<void>((resolve, reject) => {
            if (overload === "callback query") {
              pool.query("SELECT 1", (error: Error | null) => {
                if (error) reject(error);
                else resolve();
              });
            } else {
              pool.connect((error, client, release) => {
                if (error || !client) {
                  reject(error ?? new Error("Missing acquired client"));
                  return;
                }
                client.query("SELECT 1", (queryError: Error | null) => {
                  release();
                  if (queryError) reject(queryError);
                  else resolve();
                });
              });
            }
          });
        });
        expect(pool.waitingCount).toBe(1);
        inSqlPhase("chat-releaser", () => {
          holderState.released = true;
          held.release();
        });
        await pending;
        expect(trace.queries).toHaveLength(1);
        expect(trace.queries[0]).toMatchObject({
          label: "signal-owner",
          tag: "signal-owner",
          transaction: null,
        });
        expect(trace.checkouts).toHaveLength(1);
        expect(trace.checkouts[0]?.label).toBe("signal-owner");
        expect(observed).toEqual(["signal-owner"]);
      } finally {
        if (!holderState.released) held.release();
        trace.restore();
      }
    },
  );

  it("attributes queued pool callbacks and queries to their requester rather than the releasing signal", async () => {
    const pool = env.pool(1);
    expectPostgresPoolEvictions(pool, "22012", 1);
    const trace = instrumentPostgresPool(pool, { label: sqlPhaseLabel });
    const holder = await pool.connect();
    trace.start();
    const held = { released: false };
    const work = [
      inSqlPhase("promise#1", () => pool.query("SELECT 1 AS promise_request"), { absolute: true }),
      inSqlPhase(
        "callback#1",
        () =>
          new Promise<void>((resolve, reject) => {
            pool.query("SELECT 2 AS callback_request", (error: Error | null) => {
              if (error) reject(error);
              else resolve();
            });
          }),
        { absolute: true },
      ),
      inSqlPhase(
        "transaction#1",
        () =>
          new Promise<void>((resolve, reject) => {
            pool.connect((error, client, release) => {
              if (error || !client) {
                reject(error ?? new Error("Missing checkout client"));
                return;
              }
              void (async () => {
                try {
                  expect(sqlPhaseLabel()).toBe("transaction#1");
                  await client.query("BEGIN");
                  await client.query("SELECT 3 AS transaction_request");
                  await client.query("COMMIT");
                  resolve();
                } catch (cause) {
                  reject(cause instanceof Error ? cause : new Error(String(cause)));
                } finally {
                  release();
                }
              })();
            });
          }),
        { absolute: true },
      ),
      inSqlPhase(
        "failure#1",
        () =>
          expect(pool.query("SELECT 1 / 0 AS failed_request")).rejects.toMatchObject({
            code: "22012",
          }),
        { absolute: true },
      ),
    ];
    const settled = Promise.allSettled(work);
    try {
      await waitFor(() => pool.waitingCount === 4);
      await inSqlPhase(
        "signal:InputSent#releaser",
        () => {
          holder.release();
          held.released = true;
          return Promise.resolve();
        },
        { absolute: true },
      );
      expect((await settled).map((result) => result.status)).toEqual(work.map(() => "fulfilled"));
      trace.stop();
      expect(trace.checkouts.map((checkout) => checkout.label)).toEqual([
        "promise#1",
        "callback#1",
        "transaction#1",
        "failure#1",
      ]);
      expect(trace.queries.map((query) => query.label)).toEqual([
        "promise#1",
        "callback#1",
        "transaction#1",
        "transaction#1",
        "transaction#1",
        "failure#1",
      ]);
      expect(trace.queries).toHaveLength(6);
      expect(trace.queries[5]?.error).toContain("division by zero");
      const { buckets } = attributeSqlLoadWindow(trace.queries, trace.checkouts, 6, 4);
      expect([...buckets.values()].reduce((n, bucket) => n + bucket.statements, 0)).toBe(6);
      expect([...buckets.values()].reduce((n, bucket) => n + bucket.checkouts, 0)).toBe(4);
      expect(buckets.has("signal:InputSent")).toBe(false);
    } finally {
      if (!held.released) holder.release();
      await settled;
      trace.restore();
    }
  });

  /* oxlint-disable typescript/unbound-method -- exact wrapper identity assertions intentionally compare unbound driver methods. */
  it("retains boundary-crossing setup evidence and restores wrappers on connected clients", async () => {
    const pool = env.pool(2);
    const client = await pool.connect();
    const originalConnect = pool.connect;
    const originalQuery = client.query;
    const path = `/tmp/unc-load-measurement-${crypto.randomUUID()}.jsonl`;
    const measurement = createLoadMeasurement(pool, env.pool(1), path);
    const trace = instrumentPostgresPool(pool, {
      label: sqlPhaseLabel,
      observe: (event) => {
        measurement.observe(event);
      },
    });
    const originalSchedule = RuntimeSignalLanes.prototype.schedule;
    const originalSignal = runtimeWebSocketDeps.onSignal;
    const diagnostics = installLoadDiagnostics(pool, env);
    const restoreLanes = measurement.installLanes();
    const gate = Promise.withResolvers<undefined>();
    try {
      const lanes = new RuntimeSignalLanes(1);
      await lanes.schedule("test-lane", async () => {
        await client.query("SELECT 1 AS lane");
      });
      const descendant = inSqlPhase(
        "signal:Handshake#setup",
        async () => {
          await gate.promise;
          await client.query("BEGIN");
          await client.query("SELECT 123 AS crossing");
          await client.query("COMMIT");
        },
        { absolute: true },
      );
      measurement.setWindow("steady");
      trace.start();
      gate.resolve(undefined);
      await descendant;
      trace.stop();
      measurement.setWindow("trailing");
      await new Promise<void>((resolve, reject) => {
        client.query("SELECT 456 AS trailing", (error: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      });
      // A setup rejection uses the same failure-safe checkpoint before cleanup.
      const setupFailure = new Error("setup timeout");
      await expect(
        (async () => {
          try {
            throw setupFailure;
          } finally {
            await measurement.flush("setup-timeout");
          }
        })(),
      ).rejects.toBe(setupFailure);
      const records = readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string;
              window: string;
              outcome?: string;
              query?: {
                label: string;
                backendPid: number;
                completedAt: number;
                transaction: number | null;
                sql: string;
              };
            },
        );
      const crossing = must(
        records.find((r) => r.type === "query-end" && r.query?.sql === "SELECT 123 AS crossing"),
        "crossing query",
      );
      expect(crossing.window).toBe("steady");
      expect(crossing.query?.label).toBe("signal:Handshake#setup");
      expect(typeof crossing.query?.transaction).toBe("number");
      expect(typeof crossing.query?.backendPid).toBe("number");
      expect(typeof crossing.query?.completedAt).toBe("number");
      expect(
        records.find((r) => r.type === "query-end" && r.query?.sql === "SELECT 456 AS trailing")
          ?.window,
      ).toBe("trailing");
      expect(records.some((r) => r.outcome === "setup-timeout")).toBe(true);
      expect(trace.queries).toHaveLength(3);
      const laneEvents = records.filter((r) => r.type.startsWith("lane-"));
      expect(laneEvents.map((r) => r.type)).toEqual(["lane-enqueue", "lane-start", "lane-end"]);
      restoreLanes();
      diagnostics.stop();
      expect(Reflect.get(RuntimeSignalLanes.prototype, "schedule")).toBe(originalSchedule);
      expect(runtimeWebSocketDeps.onSignal).toBe(originalSignal);
      trace.restore();
      expect(Reflect.get(pool, "connect")).toBe(originalConnect);
      expect(Reflect.get(client, "query")).toBe(originalQuery);
      const again = instrumentPostgresPool(pool);
      again.start();
      await client.query("SELECT 789");
      expect(again.queries).toHaveLength(1);
      again.restore();
      expect(Reflect.get(client, "query")).toBe(originalQuery);
    } finally {
      restoreLanes();
      diagnostics.stop();
      trace.restore();
      await measurement.stop();
      client.release();
      unlinkSync(path);
    }
  });

  /* oxlint-enable typescript/unbound-method */
  it("maps sampled lock waiters and blockers to driver transactions and operations", async () => {
    const pool = env.pool(2);
    const path = `/tmp/unc-load-lock-${crypto.randomUUID()}.jsonl`;
    const measurement = createLoadMeasurement(pool, env.pool(1), path);
    const trace = instrumentPostgresPool(pool, {
      label: sqlPhaseLabel,
      observe: (event) => {
        measurement.observe(event);
      },
    });
    const holder = await pool.connect();
    let waiting: Promise<import("pg").QueryResult> | undefined;
    try {
      await inSqlPhase(
        "holder#1",
        async () => {
          await holder.query("BEGIN");
          await holder.query("SELECT pg_advisory_xact_lock(1671001)");
        },
        { absolute: true },
      );
      waiting = inSqlPhase("waiter#1", () => pool.query("SELECT pg_advisory_xact_lock(1671001)"), {
        absolute: true,
      });
      // Observe any rejection immediately, then await the original promise after releasing the holder.
      void waiting.catch(() => undefined);
      const readRows = () =>
        readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                type: string;
                rows?: {
                  driver: { op?: string; transaction?: number };
                  blockerDrivers: { op?: string; transaction?: number }[];
                }[];
              },
          );
      const readSample = () =>
        readRows()
          .filter((row) => row.type === "lock-sample")
          .flatMap((row) => row.rows ?? [])
          .find((row) => row.driver.op === "waiter#1");
      await waitFor(() => readSample() !== undefined, { timeout: 5000 });
      const sample = readSample();
      expect(
        sample?.blockerDrivers.some(
          (row) => row.op === "holder#1" && typeof row.transaction === "number",
        ),
      ).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      if (waiting) await waiting;
      holder.release();
      await measurement.stop();
      trace.restore();
      unlinkSync(path);
    }
  });

  it("counts rejected callback/promise checkouts without changing their errors", async () => {
    const pool = env.pool(1);
    const trace = instrumentPostgresPool(pool);
    await pool.end();
    trace.start();
    await expect(pool.connect()).rejects.toThrow("Cannot use a pool after calling end");
    await new Promise<void>((resolve) => {
      pool.connect((error) => {
        expect(error?.message).toContain("Cannot use a pool after calling end");
        resolve();
      });
    });
    expect(trace.checkouts).toHaveLength(2);
    expect(trace.queries).toEqual([]);
    trace.stop();
    await expect(pool.connect()).rejects.toThrow("Cannot use a pool after calling end");
    expect(trace.checkouts).toHaveLength(2);
  });

  it.each(SOCKET_BASELINE_CASES)(
    "counts cold, warm and repeated %s through the real socket",
    async (type) => {
      resetRuntimeConnectionsForTests();
      const { pool, onClose } = socketCase(env);
      // Publication work is attributed by async context, not by the wall-clock
      // window of the publisher call: lane work that overlaps it stays lane work.
      const publicationScope = new AsyncLocalStorage<true>();
      const trace = instrumentPostgresPool(pool, {
        tag: () => (publicationScope.getStore() ? "publication" : undefined),
      });
      const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
      setTestDb(db);
      const initialState =
        type === "AgentSpawned" || type === "AgentStateChanged non-live→working"
          ? "unknown"
          : type === "AgentStateChanged idle→working"
            ? "idle"
            : "working";
      // A worker exits: a coordinator exit would fail the task.
      const exits = type === "AgentExited";
      const f = await scaffoldTask(db, {
        withWorker: exits,
        withoutLifecycle: true,
        coordinatorState: initialState,
        workerState: initialState,
      });
      const runtime = await createTestRuntime(db, { accountId: f.accountId });
      const incarnation = crypto.randomUUID(),
        connectionId = crypto.randomUUID(),
        streamEpoch = crypto.randomUUID();
      const agentId = exits ? must(f.worker, "exiting worker").id : f.coordinator.id;
      const identity = { executionGeneration: 1, spawnIncarnationId: incarnation, turnEpoch: 4 };
      let exitIncarnation = incarnation;
      let sendInputs = 0;
      await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, f.taskId));
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          turnIncarnationId: incarnation,
          executionGeneration: 1,
          turnEpoch: 4,
          pid: type === "AgentSpawned" ? null : 1234,
        })
        .where(eq(agents.id, agentId));
      await seedAgentLifecycleProjection(db, agentId);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date() })
        .where(eq(runtimes.id, runtime.runtimeId));
      const completed = new Set<string>();
      const telemetryDrainQueries = new Set<DriverTrace["queries"][number]>();
      const telemetryDrainCheckouts = new Set<DriverTrace["checkouts"][number]>();
      let measuringBaseline = false;
      const ackSent = new Map<string, ReturnType<typeof driverCounts>>();
      let observingSend = false;
      const server = await startRuntimeWsTestServer({
        observeSignal: (_signal, ctx) => {
          const socket = ctx.ws;
          if (observingSend) return;
          observingSend = true;
          socket.send = new Proxy(socket.send.bind(socket), {
            apply(target, receiver, args) {
              const data = args[0] as string | Buffer;
              if (typeof data === "string") {
                const ack = signalAckSchema.safeParse(JSON.parse(data));
                if (ack.success)
                  ackSent.set(ack.data.signalId, driverCounts(trace.queries, trace.checkouts));
              }
              Reflect.apply(target, receiver, args);
              return undefined;
            },
          });
        },
        afterSignal: async (_signal, ctx) => {
          // Drain immediately at the completion witness: a trailing timer must
          // not race the next measurement window or hide publication SQL.
          if (measuringBaseline) {
            const queryStart = trace.queries.length;
            const checkoutStart = trace.checkouts.length;
            await drainTaskTelemetryPublications();
            for (const query of trace.queries.slice(queryStart)) telemetryDrainQueries.add(query);
            for (const checkout of trace.checkouts.slice(checkoutStart))
              telemetryDrainCheckouts.add(checkout);
          }
          completed.add(ctx.signalId);
        },
      });
      const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
      // Setup may throw before awaiting open. Own termination errors from
      // acquisition without leaving a rejected promise during cleanup.
      const connection = new Promise<Error | null>((resolve) => {
        ws.once("open", () => {
          resolve(null);
        });
        ws.once("error", resolve);
      });
      onClose(async () => {
        ws.terminate();
        await server.close();
      });
      const acks = new Map<string, ReturnType<typeof driverCounts>>();
      const publicationQueries = new Set<DriverTrace["queries"][number]>();
      // A transport sink uses the real hub and database membership admission.
      const viewerSend = vi.fn<(data: string | Buffer) => void>();
      const viewerClose = vi.fn<() => void>();
      const transport = { readyState: WebSocket.OPEN, send: viewerSend, close: viewerClose };
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- only the sink transport is mocked; admission uses the real database.
      const viewer = transport as unknown as import("ws").WebSocket;
      const unsubscribe: (() => void)[] = [];
      if (type.endsWith("local viewer")) {
        const identity = {
          membershipId: f.membershipId,
          accountId: f.accountId,
          userId: f.userId,
          projectId: f.projectId,
        };
        unsubscribe.push(registerUiTaskSubscriber(f.taskId, viewer, "verbose", identity));
        unsubscribe.push(registerUserSubscriber(identity, viewer));
      }
      const publish = eventPublisher.publishInsertedTaskEvent;
      const publicationSpy = vi
        .spyOn(eventPublisher, "publishInsertedTaskEvent")
        .mockImplementation((...args) => {
          const batch = publicationBatches.currentPublicationBatch();
          if (batch) eventBatches.add(batch);
          return publicationScope.run(true, () => publish(...args));
        });
      // The event's coalesced task tail runs at its publication group's finish.
      const eventBatches = new WeakSet<publicationBatches.PublicationBatch>();
      const finish = publicationBatches.finishPublicationBatch;
      const finishSpy = vi
        .spyOn(publicationBatches, "finishPublicationBatch")
        .mockImplementation((...args) =>
          eventBatches.has(args[1])
            ? publicationScope.run(true, () => finish(...args))
            : finish(...args),
        );
      try {
        ws.on("message", (raw) => {
          const frame = JSON.parse(
            Buffer.isBuffer(raw)
              ? raw.toString("utf8")
              : Buffer.from(raw as ArrayBuffer).toString("utf8"),
          ) as { kind?: string; commandId?: string };
          const ack = signalAckSchema.safeParse(frame);
          if (ack.success)
            acks.set(ack.data.signalId, driverCounts(trace.queries, trace.checkouts));
          const command = controlPlaneToRuntimeMessageSchema.safeParse(frame);
          if (command.success && command.data.command.type === "SendInput") sendInputs++;
          if (frame.kind === "command" && frame.commandId)
            ws.send(
              JSON.stringify({
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId: frame.commandId,
                accepted: true,
              }),
            );
        });
        const connectionError = await connection;
        if (connectionError) throw connectionError;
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
              availableAdapters: [
                {
                  id: "claude",
                  name: "Claude",
                  models: [
                    { efforts: [], id: "opus" },
                    { efforts: [], id: "sonnet" },
                  ],
                },
              ],
            }),
          ),
        );
        await ws.waitForAdmission();
        const snapshotId = crypto.randomUUID();
        ws.send(
          JSON.stringify(
            signalEnvelope(
              activeAgentsSignal(
                [
                  {
                    agentId: String(agentId),
                    ...identity,
                    state: initialState,
                    ...(type === "AgentSpawned" ? {} : { pid: 1234 }),
                  },
                ],
                connectionId,
                { streamEpoch, stateSequenceHighWater: 0 },
              ),
              snapshotId,
            ),
          ),
        );
        await waitFor(() => completed.has(snapshotId), {
          timeout: 10_000,
          message: "baseline snapshot did not finish",
        });
        await server.settle();
        let sequence = 0;
        const signal = (): RuntimeSignal => {
          const owner = { agentId: String(agentId), ...identity };
          switch (type) {
            case "AgentStateChanged working→idle":
            case "AgentStateChanged working→idle pending input":
            case "AgentStateChanged idle→working":
            case "AgentStateChanged non-live→working":
            case "AgentStateChanged live→working":
            case "AgentStateChanged live→working local viewer":
              return {
                type: "AgentStateChanged",
                ...owner,
                streamEpoch,
                stateSequence: ++sequence,
                state: {
                  newState: type.startsWith("AgentStateChanged working→idle") ? "idle" : "working",
                },
              };
            case "AgentExited":
              return {
                type,
                agentId: owner.agentId,
                executionGeneration: 1,
                spawnIncarnationId: exitIncarnation,
                streamEpoch,
                stateSequence: ++sequence,
                exitCode: 0,
                signal: null,
                exitReason: "stopped",
              };
            case "WorktreeChanged":
              return {
                uncommittedOnly: true,
                type,
                agentId: owner.agentId,
                executionGeneration: 1,
                spawnIncarnationId: incarnation,
                streamEpoch,
                stateSequence: ++sequence,
                dirty: true,
                changedFiles: [
                  { path: "src/changed.ts", kind: "modified", additions: 1, deletions: 0 },
                ],
              };
            case "InputSent":
              return {
                type,
                ...owner,
                text: "baseline input",
                timestamp: new Date().toISOString(),
              };
            case "AgentSpawned":
              return {
                type,
                agentId: owner.agentId,
                executionGeneration: 1,
                spawnIncarnationId: incarnation,
                streamEpoch,
                stateSequence: ++sequence,
                pid: 1234,
                worktreePath: "/w1",
              };
            case "ExternalMcpCall":
              return {
                type,
                agentId: owner.agentId,
                executionGeneration: 1,
                spawnIncarnationId: incarnation,
                alias: "test",
                integrationId: "test-integration",
                invocationId: crypto.randomUUID(),
                method: "tools/call",
                tool: "test",
                status: "ok",
                httpStatus: 200,
                latencyMs: 10,
              };
            case "ContextLength":
            case "ContextLength local viewer":
              return {
                type: "ContextLength",
                ...owner,
                tokensUsed: 100,
                tokensMax: 200_000,
                compactions: 0,
              };
            case "TokenUsage":
              return {
                type,
                agentId: owner.agentId,
                executionGeneration: 1,
                spawnIncarnationId: incarnation,
                usage: {
                  inputTokens: 10,
                  outputTokens: 3,
                  cacheReadInputTokens: 2,
                  cacheCreationInputTokens: 1,
                },
              };
            case "AgentResponseDelta":
              return { type, ...owner, responseId: 1, delta: "baseline delta" };
            case "ClaudeUsageReport":
            case "ClaudeUsageReport local viewer":
              return {
                type: "ClaudeUsageReport",
                fiveHour: { utilizationPct: 41, resetsAt: "2027-01-01T00:00:00.000Z" },
                capturedAt: new Date().toISOString(),
              };
            case "CodexUsageReport":
            case "CodexUsageReport local viewer":
              return {
                type: "CodexUsageReport",
                primary: { utilizationPct: 41, windowDurationMins: 300 },
                capturedAt: new Date().toISOString(),
              };
            case "ActiveAgents":
              return activeAgentsSignal(
                [{ agentId: String(agentId), ...identity, state: "working", pid: 1234 }],
                connectionId,
                { streamEpoch, stateSequenceHighWater: ++sequence },
              );
          }
        };
        const telemetry =
          type.startsWith("ContextLength") ||
          type === "TokenUsage" ||
          type === "AgentResponseDelta";
        let last: { signal: RuntimeSignal; signalId: string } | undefined;
        for (const [index, phase] of ["cold", "warm", "replay"].entries()) {
          trace.stop();
          if (phase === "warm" && type.startsWith("AgentStateChanged")) {
            const row = must(
              (await db.select().from(agents).where(eq(agents.id, agentId)))[0],
              "baseline owner",
            );
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: f.taskId,
                agentId,
                previousLifecycleEventId: row.lastLifecycleEventId,
                dedupeKey: crypto.randomUUID(),
                source: "system",
                payload: {
                  type: "AgentLifecycleStateChanged",
                  agentId,
                  runtimeId: runtime.runtimeId,
                  executionGeneration: 1,
                  spawnIncarnationId: incarnation,
                  turnEpoch: row.turnEpoch,
                  state: initialState,
                  stateSource: "control_plane",
                },
              }),
            );
          }
          if (phase === "warm" && exits) {
            // Respawn under a fresh incarnation so the warm exit is a live exit.
            exitIncarnation = crypto.randomUUID();
            await db
              .update(agents)
              .set({ turnIncarnationId: exitIncarnation, state: "unknown", pid: null })
              .where(eq(agents.id, agentId));
            const spawnedId = crypto.randomUUID();
            ws.send(
              JSON.stringify(
                signalEnvelope(
                  {
                    type: "AgentSpawned",
                    agentId: String(agentId),
                    executionGeneration: 1,
                    spawnIncarnationId: exitIncarnation,
                    streamEpoch,
                    stateSequence: ++sequence,
                    pid: 1234,
                    worktreePath: "/w1",
                  },
                  spawnedId,
                ),
              ),
            );
            await waitFor(() => acks.has(spawnedId), {
              timeout: 10_000,
              message: "warm respawn did not finish",
            });
            await server.settle();
            await drainDueJob(db, "socket-free-effects");
            await server.settle();
          }
          const pendingInput =
            type === "AgentStateChanged working→idle pending input" && phase !== "replay"
              ? ulid()
              : null;
          if (pendingInput)
            await db.insert(pendingAgentInputs).values({
              id: pendingInput,
              taskId: f.taskId,
              targetAgentId: agentId,
              payload: `queued while working (${phase})`,
              kind: "review_notice",
            });
          sendInputs = 0;
          const current =
            phase === "replay"
              ? must(last, "warm frame")
              : { signal: signal(), signalId: crypto.randomUUID() };
          last = current;
          const eventCountBefore = (
            await db.select({ id: events.id }).from(events).where(eq(events.taskId, f.taskId))
          ).length;
          completed.delete(current.signalId);
          acks.delete(current.signalId);
          ackSent.delete(current.signalId);
          viewerSend.mockClear();
          publicationQueries.clear();
          telemetryDrainQueries.clear();
          telemetryDrainCheckouts.clear();
          measuringBaseline = true;
          trace.start();
          ws.send(JSON.stringify(signalEnvelope(current.signal, current.signalId)));
          await waitFor(
            () =>
              telemetry || type === "ActiveAgents"
                ? completed.has(current.signalId)
                : acks.has(current.signalId),
            { timeout: 10_000, message: `${type} ${phase} did not finish` },
          );
          await server.settle();
          trace.stop();
          measuringBaseline = false;
          for (const query of trace.queries)
            if (query.tag === "publication") publicationQueries.add(query);
          if (phase !== "replay" && !telemetry)
            expect(
              trace.queries.filter((query) =>
                /^\s*select\b[\s\S]*?from "runtime_signal_receipts"/i.test(query.sql),
              ),
            ).toEqual([]);
          const total = driverCounts(trace.queries, trace.checkouts);
          const ingressQueries = trace.queries.filter((query) => !telemetryDrainQueries.has(query));
          const ingressCheckouts = trace.checkouts.filter(
            (checkout) => !telemetryDrainCheckouts.has(checkout),
          );
          const transactionQueries = trace.queries.filter(
            (q) => q.transaction !== null && !publicationQueries.has(q),
          );
          // The first transaction owns telemetry admission/event insertion.
          // Card projection locks in its trailing publication are outside it.
          const ingressTransaction = ingressQueries.find(
            (query) => query.kind === "begin",
          )?.transaction;
          const admissionQueries = ingressQueries.filter(
            (query) => query.transaction !== null && query.transaction === ingressTransaction,
          );
          if (telemetry) {
            // TokenUsage must lock inside its admission UPDATE, never in a
            // separate (task or agent) acquisition statement.
            const writeLocks = admissionQueries.filter((query) =>
              /\bfor\s+(?:no\s+key\s+)?update\b/i.test(query.sql),
            );
            if (type === "TokenUsage") {
              expect(writeLocks).toHaveLength(1);
              expect(writeLocks[0]?.sql).toMatch(
                /^update "agents" set "token_usage"[\s\S]*from "agents".*for no key update skip locked/i,
              );
            } else {
              expect(writeLocks).toEqual([]);
            }
          }
          // Owner arming must finish before shared receipt or card-counter locks.
          for (const [position, query] of trace.queries.entries()) {
            if (!/^WITH\s+"?due_work_/.test(query.sql.trim())) continue;
            const earlierSharedCounter = trace.queries
              .slice(0, position)
              .some(
                (earlier) =>
                  earlier.transaction === query.transaction &&
                  /^(?:(?:UPDATE|INSERT INTO) "runtime_signal_receipt_retention"|INSERT INTO project_task_card_counters)/i.test(
                    earlier.sql.trim(),
                  ),
              );
            expect(earlierSharedCounter).toBe(false);
          }
          const measurement = {
            type,
            phase,
            scenario:
              type === "AgentStateChanged non-live→working" && phase === "warm"
                ? "stale-live-hint root retry"
                : "ordinary",
            ack: ackSent.get(current.signalId) ?? null,
            lane: total,
            ingress: driverCounts(ingressQueries, ingressCheckouts),
            admission: driverCounts(admissionQueries),
            telemetryDrain: driverCounts([...telemetryDrainQueries], [...telemetryDrainCheckouts]),
            transaction: driverCounts(transactionQueries),
            publication: publicationQueries.size,
          };
          console.log("SOCKET_SQL_BASELINE", JSON.stringify(measurement));
          if (process.env.UNC_SIGNAL_SQL_TRACE)
            writeFileSync(
              `${process.env.UNC_SIGNAL_SQL_TRACE}.${type.replace(/[^a-zA-Z0-9]/g, "-")}.${phase}.json`,
              JSON.stringify({ measurement, queries: trace.queries }, null, 2),
            );
          const bound = SOCKET_BASELINE_LIMITS[type];
          const beforeAck = ackSent.get(current.signalId);
          expect(authorityCapCount(trace.queries)).toBe(
            must(bound.gateCaps[index], "gate cap count"),
          );
          expect(
            trace.queries.filter((query) => query.sql.includes('from "runtime_authority_gates"')),
          ).toHaveLength(must(bound.gateCaps[index], "gate acquisitions"));
          expect(total.total).toBeGreaterThan(0);
          expect(total.total).toBe(must(bound.lane[index], "lane bound"));
          expect(total.checkouts).toBeGreaterThan(0);
          expect(total.checkouts).toBe(must(bound.laneCheckouts[index], "lane checkout bound"));
          expect(transactionQueries.length).toBe(
            must(bound.transaction[index], "transaction bound"),
          );
          expect(publicationQueries.size).toBe(must(bound.publication[index], "publication bound"));
          if (bound.ack) {
            const observed = must(beforeAck, "server did not send ACK");
            expect(observed.total).toBeGreaterThan(0);
            expect(observed.total).toBeLessThanOrEqual(must(bound.ack[index], "ACK bound"));
            expect(observed.checkouts).toBeGreaterThan(0);
            expect(observed.checkouts).toBeLessThanOrEqual(
              must(must(bound.ackCheckouts, "ACK checkout bounds")[index], "ACK checkout bound"),
            );
            expect(total.total).toBeGreaterThanOrEqual(observed.total);
          } else expect(beforeAck).toBeUndefined();
          // Snapshot replay aborts without accepting a barrier. A stale cached
          // live hint aborts one root before retrying the durable receipt.
          const snapshotReplay = type === "ActiveAgents" && phase === "replay";
          const staleHintRetry = type === "AgentStateChanged non-live→working" && phase === "warm";
          // A same-turn working report skips the lifecycle append and its savepoint.
          const redundantWorking =
            type === "AgentStateChanged live→working" ||
            type === "AgentStateChanged live→working local viewer";
          const pauseCases: readonly SocketBaselineCase[] = [
            "AgentStateChanged working→idle",
            "AgentStateChanged working→idle pending input",
            "AgentStateChanged idle→working",
            "AgentStateChanged non-live→working",
            "AgentStateChanged live→working",
            "AgentStateChanged live→working local viewer",
            "AgentExited",
            "AgentSpawned",
            "ActiveAgents",
          ];
          if (pauseCases.includes(type)) {
            const snapshot = type === "ActiveAgents";
            const scalar = !snapshot && phase !== "replay" ? (staleHintRetry ? 2 : 1) : 0;
            expect(taskPauseGuardCounts(trace.queries)).toMatchObject({
              stopBatches: snapshot ? 1 : 0,
              ownerBatches: snapshot ? 1 : 0,
              stopReads: scalar,
              applicability:
                type === "AgentStateChanged working→idle pending input" && phase !== "replay"
                  ? 3
                  : scalar,
            });
            const savepoints =
              snapshot || phase === "replay"
                ? 0
                : type === "AgentSpawned" || redundantWorking
                  ? 1
                  : staleHintRetry
                    ? 4
                    : 2;
            expect(total.savepoint).toBe(savepoints);
            expect(total.release).toBe(savepoints - (staleHintRetry ? 1 : 0));
          }
          const rollbackCount = snapshotReplay || staleHintRetry ? 1 : 0;
          const rootRollbacks = trace.queries.filter(
            (query) =>
              query.kind === "rollback" && !/^rollback\s+to\b/i.test(query.sql.trimStart()),
          ).length;
          expect(total.rollback).toBe(rollbackCount + (staleHintRetry ? 1 : 0));
          expect(rootRollbacks).toBe(rollbackCount);
          expect(total.begin).toBe(total.commit + rootRollbacks);
          expect(total.begin).toBe(must(bound.begin[index], "transaction starts"));
          expect(total.savepoint).toBe(total.release + (staleHintRetry ? 1 : 0));
          expect(telemetryDrainQueries.size).toBe(
            must(bound.drain[index], "telemetry drain statements"),
          );
          expect(telemetryDrainCheckouts.size).toBe(
            must(bound.drainCheckouts[index], "telemetry drain checkouts"),
          );
          expect(measurement.telemetryDrain.begin).toBe(
            must(bound.drainBegin[index], "telemetry drain transactions"),
          );
          if (staleHintRetry) {
            expect(admissionQueries.at(-1)?.sql.trim().toLowerCase()).toBe("rollback");
            expect(admissionQueries.some((query) => query.kind === "commit")).toBe(false);
          }
          const owner = must(
            (await db.select().from(agents).where(eq(agents.id, agentId)))[0],
            "measured owner",
          );
          if (type === "AgentStateChanged working→idle") expect(owner.state).toBe("idle");
          // The queued input reaches the idle owner in exactly one SendInput.
          if (type === "AgentStateChanged working→idle pending input")
            expect(sendInputs).toBe(pendingInput ? 1 : 0);
          else expect(sendInputs).toBe(0);
          if (exits) {
            expect(owner).toMatchObject({ state: "unknown", pid: null });
            const exitRepairs = await db
              .select({ state: taskEffects.state })
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.taskId, f.taskId),
                  eq(taskEffects.effectKind, "db_repair"),
                  sql`${taskEffects.payload}->>'repairKey' LIKE 'runtime_agent_exit:%'`,
                  eq(taskEffects.state, "pending"),
                ),
              );
            expect(exitRepairs).toHaveLength(phase === "replay" ? 0 : 1);
          }
          if (type.includes("→working")) expect(owner.state).toBe("working");
          if (type === "AgentSpawned") expect(owner.pid).toBe(1234);
          const receipts = await db
            .select()
            .from(runtimeSignalReceipts)
            .where(
              and(
                eq(runtimeSignalReceipts.runtimeId, runtime.runtimeId),
                eq(runtimeSignalReceipts.signalId, current.signalId),
              ),
            );
          if (telemetry) {
            expect(receipts).toEqual([]);
            expect(acks.has(current.signalId)).toBe(false);
          } else if (type === "ActiveAgents") {
            expect(receipts).toEqual([]);
            expect(acks.has(current.signalId)).toBe(false);
          } else expect(receipts).toMatchObject([{ result: "completed" }]);
          const eventCountAfter = (
            await db.select({ id: events.id }).from(events).where(eq(events.taskId, f.taskId))
          ).length;
          if (phase === "replay" && !telemetry) expect(eventCountAfter).toBe(eventCountBefore);
          else if (type.includes("UsageReport")) expect(eventCountAfter).toBe(eventCountBefore);
          else if (type === "ActiveAgents") {
            expect(eventCountAfter).toBeGreaterThanOrEqual(eventCountBefore);
          } else expect(eventCountAfter).toBeGreaterThan(eventCountBefore);
          if (current.signal.type === "ActiveAgents") {
            const snapshotRuntime = must(
              (
                await db
                  .select()
                  .from(runtimeStateStreamCursors)
                  .where(eq(runtimeStateStreamCursors.runtimeId, runtime.runtimeId))
              )[0],
              "snapshot runtime",
            );
            expect(snapshotRuntime.epoch).toBe(streamEpoch);
            expect(snapshotRuntime.sequence).toBe(current.signal.stateSequenceHighWater);
            expect(owner.runtimeObservedState).toBe("working");
          }
          if (type.endsWith("local viewer") && (phase !== "replay" || telemetry)) {
            expect(viewerSend).toHaveBeenCalled();
            expect(viewerClose).not.toHaveBeenCalled();
          } else if (type.endsWith("local viewer")) expect(viewerSend).not.toHaveBeenCalled();
          if (type.includes("UsageReport")) {
            const runtimeRow = must(
              (await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId)))[0],
              "usage runtime",
            );
            const adapter = type.startsWith("Claude") ? "claude" : "codex";
            expect(runtimeRow.lastUsage?.[adapter]?.fiveHour?.utilizationPct).toBe(41);
          }
          // Future scheduler work is not part of socket settle. Account for
          // claiming, policy reads, effects and completion in its own window.
          trace.start();
          const quiescence = await drainTaskQuiescenceJobs(db, { taskId: f.taskId });
          await drainTaskTelemetryPublications();
          await server.settle();
          trace.stop();
          expect(quiescence.failed).toBe(0);
          expect(quiescence.errors).toEqual([]);
          const job = driverCounts(trace.queries, trace.checkouts);
          if (
            quiescence.claimed > 0 &&
            (type === "AgentExited" ||
              type === "AgentStateChanged working→idle" ||
              type === "AgentStateChanged working→idle pending input")
          ) {
            // Advisory job/domain checks straddle entry; completion rediscovers its locked scope.
            expect(taskPauseGuardCounts(trace.queries)).toMatchObject({
              applicability: type === "AgentExited" ? 3 : 4,
              advisory: 2,
              discovery: 2,
              taskLocks: 1,
              stateLocks: 1,
            });
          }

          if (process.env.UNC_SIGNAL_SQL_TRACE)
            writeFileSync(
              `${process.env.UNC_SIGNAL_SQL_TRACE}.${type.replace(/[^a-zA-Z0-9]/g, "-")}.${phase}.quiescence.json`,
              JSON.stringify({ job, queries: trace.queries }, null, 2),
            );
          // The exit follow-up is socket-free effect work: drain it in its own window.
          let effects: { claimed: number; counts: ReturnType<typeof driverCounts> } | null = null;
          if (exits) {
            trace.start();
            const batch = await drainDueJob(db, "socket-free-effects");
            await server.settle();
            trace.stop();
            expect(batch.errors).toEqual([]);
            expect(taskPauseGuardCounts(trace.queries)).toMatchObject({
              applicability: batch.claimed > 0 ? 2 : 0,
              advisory: batch.claimed > 0 ? 1 : 0,
            });
            effects = {
              claimed: batch.claimed,
              counts: driverCounts(trace.queries, trace.checkouts),
            };
          }
          const followup = { claimed: quiescence.claimed, counts: job, effects };
          const pinned = SOCKET_FOLLOWUP_BASELINE[type];
          if (pinned) expect(followup).toEqual(pinned[index]);
          else {
            const claimedJob = type === "AgentStateChanged working→idle" && phase !== "replay";
            expect(followup).toEqual({
              claimed: claimedJob ? 1 : 0,
              counts: {
                total: claimedJob ? 32 : 5,
                checkouts: claimedJob ? 7 : 1,
                begin: claimedJob ? 3 : 1,
                commit: claimedJob ? 3 : 1,
                rollback: 0,
                savepoint: 0,
                release: 0,
              },
              effects: null,
            });
          }
          socketBaselineRows.push({ ...measurement, followup });
          console.log(
            "SOCKET_SQL_QUIESCENCE",
            JSON.stringify({ type, phase, ...quiescence, counts: job, effects }),
          );
        }
      } finally {
        trace.stop();
        publicationSpy.mockRestore();
        finishSpy.mockRestore();
        for (const remove of unsubscribe) remove();
        viewerSend.mockRestore();
        viewerClose.mockRestore();
      }
    },
    60_000,
  );
});

describePostgres("runtime socket delayed-query load", () => {
  it("drains a bounded outbox while ten agents share one runtime", async () => {
    const env = await createPostgresTestEnv({
      label: "runtime-socket-load",
      schema: { kind: "app" },
    });
    const pool = env.pool(20);
    const trace = instrumentPostgresPool(pool, { latencyMs: 10 });
    const diagnostics = process.env.UNC_LOAD_DIAG ? installLoadDiagnostics(pool, env) : undefined;
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    setTestDb(db);
    resetRuntimeConnectionsForTests();
    const first = await scaffoldTask(db, { withoutLifecycle: true });
    const fixtures = [first];
    for (let index = 1; index < 6; index++)
      fixtures.push(
        await scaffoldTask(db, {
          accountId: first.accountId,
          userId: first.userId,
          withWorker: index < 4,
          withoutLifecycle: true,
        }),
      );
    const runtime = await createTestRuntime(db, { accountId: first.accountId });
    const owners = fixtures
      .flatMap((f) => [f.coordinator, ...(f.worker ? [f.worker] : [])])
      .map((agent, index) => ({
        agentId: String(agent.id),
        executionGeneration: 1,
        spawnIncarnationId: crypto.randomUUID(),
        turnEpoch: 4,
        pid: 1200 + index,
      }));
    expect(owners).toHaveLength(10);
    await db
      .update(tasks)
      .set({ runtimeId: runtime.runtimeId })
      .where(
        inArray(
          tasks.id,
          fixtures.map((f) => f.taskId),
        ),
      );
    for (const owner of owners) {
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          executionGeneration: 1,
          turnIncarnationId: owner.spawnIncarnationId,
          turnEpoch: 4,
          pid: owner.pid,
        })
        .where(eq(agents.id, Number(owner.agentId)));
      await seedAgentLifecycleProjection(db, Number(owner.agentId));
    }
    await db
      .update(runtimes)
      .set({ lastUsageProbeAt: new Date() })
      .where(eq(runtimes.id, runtime.runtimeId));
    const connectionId = crypto.randomUUID(),
      streamEpoch = crypto.randomUUID();
    const completed = new Set<string>(),
      generatedIds = new Set<string>();
    const taskForAgent = new Map(
      fixtures.flatMap((f) =>
        [f.coordinator, ...(f.worker ? [f.worker] : [])].map(
          (agent) => [String(agent.id), f.taskId] as const,
        ),
      ),
    );
    const expectedByTask = new Map<string, string[]>(),
      startedByTask = new Map<string, string[]>(),
      handledByTask = new Map<string, string[]>();
    const appendOrder = (map: Map<string, string[]>, signal: RuntimeSignal, id: string) => {
      if (!("agentId" in signal)) throw new Error("load frame requires an agent");
      const task = must(taskForAgent.get(signal.agentId), "load task");
      const order = map.get(task) ?? [];
      order.push(id);
      map.set(task, order);
    };
    const failures: string[] = [];
    const isRuntimeWsFailure = (arg: string) =>
      /\[runtime-ws\].*(?:Invalid inbound|Error|failed)/i.test(arg);
    const warn = console.warn.bind(console),
      error = console.error.bind(console);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: ConsoleArgs) => {
      for (const arg of args)
        if (typeof arg === "string" && isRuntimeWsFailure(arg)) failures.push(arg);
      warn(...args);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: ConsoleArgs) => {
      for (const arg of args)
        if (typeof arg === "string" && isRuntimeWsFailure(arg)) failures.push(arg);
      error(...args);
    });
    const server = await startRuntimeWsTestServer({
      observeSignal: (signal, ctx) => {
        if (generatedIds.has(ctx.signalId)) appendOrder(startedByTask, signal, ctx.signalId);
      },
      afterSignal: (signal, ctx) => {
        completed.add(ctx.signalId);
        if (generatedIds.has(ctx.signalId)) appendOrder(handledByTask, signal, ctx.signalId);
      },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    interface Pending {
      id: string;
      signal: RuntimeSignal;
      generatedAt: number;
    }
    const pending = new Map<string, Pending>(),
      inFlight = new Set<string>();
    const overflow: Pending[] = [],
      submitIds = new Set<string>();
    let acked = 0,
      producerStopped = false,
      loadStarted = false,
      loadFinished = false;
    const ackCounts = new Map<string, number>();
    const outboxDrained = Promise.withResolvers<undefined>();
    void outboxDrained.promise.catch(() => undefined);
    ws.on("close", () => {
      if (loadStarted && !loadFinished)
        outboxDrained.reject(new Error("runtime socket closed before the load completed"));
    });
    let submitStarted = 0,
      submitAckMs = Infinity,
      burstAt = 0,
      burstRecoveryMs = Infinity;
    let timer: ReturnType<typeof setInterval> | undefined;
    const windows = Array.from({ length: 3 }, () => ({ maxDepth: 0, oldestMs: 0 }));
    const pump = () => {
      while (inFlight.size < 64 && overflow.length && ws.readyState === WebSocket.OPEN) {
        const item = must(overflow.shift(), "overflow head");
        inFlight.add(item.id);
        ws.send(JSON.stringify(signalEnvelopeSchema.parse(signalEnvelope(item.signal, item.id))));
      }
    };
    try {
      ws.on("message", (raw) => {
        const frame = JSON.parse(
          Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8"),
        ) as { kind?: string; commandId?: string };
        const ack = signalAckSchema.safeParse(frame);
        if (ack.success) {
          ackCounts.set(ack.data.signalId, (ackCounts.get(ack.data.signalId) ?? 0) + 1);
          if (pending.has(ack.data.signalId)) acked++;
          pending.delete(ack.data.signalId);
          inFlight.delete(ack.data.signalId);
          submitIds.delete(ack.data.signalId);
          if (submitStarted && submitIds.size === 0 && submitAckMs === Infinity)
            submitAckMs = performance.now() - submitStarted;
          pump();
          if (burstAt && pending.size <= 15 && burstRecoveryMs === Infinity)
            burstRecoveryMs = performance.now() - burstAt;
          if (producerStopped && pending.size === 0) outboxDrained.resolve(undefined);
        }
        if (frame.kind === "command" && frame.commandId)
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.commandId,
              accepted: true,
            }),
          );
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
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
          }),
        ),
      );
      await ws.waitForAdmission();
      const snapshotId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              owners.map((owner) => ({ ...owner, state: "working" })),
              connectionId,
              { streamEpoch, stateSequenceHighWater: 0 },
            ),
            snapshotId,
          ),
        ),
      );
      await waitFor(() => completed.has(snapshotId), { timeout: 15_000 });
      await server.settle();
      let sequence = 0;
      const emissions = owners.map(() => 0);
      const makeSignal = (index: number, inputOnly = false): RuntimeSignal => {
        const kind = inputOnly ? 2 : (emissions[index] ?? 0) % 5;
        if (!inputOnly) emissions[index] = (emissions[index] ?? 0) + 1;
        return loadSignal(must(owners[index], "load owner"), kind, streamEpoch, () => ++sequence);
      };
      const enqueue = (index: number, submit = false) => {
        const item = {
          id: crypto.randomUUID(),
          signal: makeSignal(index, submit),
          generatedAt: performance.now(),
        };
        generatedIds.add(item.id);
        appendOrder(expectedByTask, item.signal, item.id);
        pending.set(item.id, item);
        overflow.push(item);
        if (submit) submitIds.add(item.id);
      };
      loadStarted = true;
      trace.start();
      diagnostics?.start();
      const started = performance.now();
      let generated = 0;
      let timelineSecond = -1,
        lastTimelineAcked = 0;
      const timeline: object[] = [];
      const producerFinished = Promise.withResolvers<undefined>();
      timer = setInterval(() => {
        const now = performance.now(),
          elapsed = now - started;
        // Arrival deadlines do not depend on acknowledgements.
        while (generated < Math.min(250, Math.floor(elapsed / 200)))
          enqueue(generated++ % owners.length);
        if (!submitStarted && elapsed >= 25_000) {
          submitStarted = now;
          for (let index = 0; index < 5; index++) enqueue(0, true);
        }
        if (!burstAt && elapsed >= 40_000) {
          burstAt = now;
          for (let index = 0; index < 100; index++) enqueue(index % owners.length);
        }
        pump();
        if (burstAt) {
          const second = Math.floor((now - burstAt) / 1000);
          if (second !== timelineSecond) {
            timeline.push({
              second,
              depth: pending.size,
              inFlight: inFlight.size,
              overflow: overflow.length,
              acked,
              acksPerSecond: second === 0 ? 0 : acked - lastTimelineAcked,
              ...(diagnostics?.lanes() ?? {}),
            });
            timelineSecond = second;
            lastTimelineAcked = acked;
          }
        }
        const window =
          elapsed >= 10_000 && elapsed < 40_000
            ? windows[Math.floor(elapsed / 10_000) - 1]
            : undefined;
        if (window) {
          window.maxDepth = Math.max(window.maxDepth, pending.size);
          for (const item of pending.values())
            window.oldestMs = Math.max(window.oldestMs, now - item.generatedAt);
        }
        if (burstAt && pending.size <= 15 && burstRecoveryMs === Infinity)
          burstRecoveryMs = now - burstAt;
        if (generated === 250) producerFinished.resolve(undefined);
      }, 10);
      await producerFinished.promise;
      clearInterval(timer);
      const stopped = performance.now();
      const depthAtStop = pending.size;
      producerStopped = true;
      if (pending.size === 0) outboxDrained.resolve(undefined);
      await outboxDrained.promise;
      const drainMs = performance.now() - stopped;
      await server.settle();
      loadFinished = true;
      console.info(
        "RUNTIME_LOAD_RESULT",
        JSON.stringify({
          windows,
          burstRecoveryMs,
          drainMs,
          submitAckMs,
          timeline,
          depthAtStop,
          remaining: pending.size,
          generated,
          totalFrames: generatedIds.size,
          acked,
          driverQueries: trace.queries.length,
          ...(diagnostics ? { diagnostics: await diagnostics.summary() } : {}),
        }),
      );
      expect(generated).toBe(250);
      expect(generatedIds.size).toBe(355);
      expect(ackCounts.size).toBe(generatedIds.size);
      for (const id of generatedIds) expect(ackCounts.get(id)).toBe(1);
      expect(failures).toEqual([]);
      expect(pending.size).toBe(0);
      expect(inFlight.size).toBe(0);
      expect(overflow).toEqual([]);
      expect(startedByTask.size).toBe(expectedByTask.size);
      expect(handledByTask.size).toBe(expectedByTask.size);
      for (const [task, order] of expectedByTask) {
        expect(startedByTask.get(task)).toEqual(order);
        expect(handledByTask.get(task)).toEqual(order);
      }
    } finally {
      if (timer) clearInterval(timer);
      trace.stop();
      diagnostics?.stop();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      loadFinished = true;
      ws.terminate();
      await server.close();
      resetRuntimeConnectionsForTests();
      setTestDb(null);
      await env.destroy();
    }
  }, 180_000);

  it("accounts SQL per operation with 100 agents across 30 tasks, chat sends and runtime passes", async () => {
    const env = await createPostgresTestEnv({
      label: "runtime-socket-load-n100",
      schema: { kind: "app" },
    });
    const pool = env.pool(20);
    const rawPath =
      process.env.UNC_LOAD_RAW_REPORT ??
      `${process.env.UNC_LOAD_REPORT ?? `/tmp/unc-load-${String(process.pid)}-${crypto.randomUUID()}`}.raw.jsonl`;
    const attribution = process.env.UNC_LOAD_TRANSACTION_REPORT;
    const stages = new Map<string, string>();
    const previousStackLimit = Error.stackTraceLimit;
    if (attribution) Error.stackTraceLimit = 40;
    const probeClaims = new Set<number>();
    let probeStarted = false;
    const trace = instrumentPostgresPool(pool, {
      latencyMs: 10 + Number(process.env.UNC_SQL_BUDGET_EXTRA_LATENCY_MS ?? 0),
      observe: (event) => {
        measurement.observe(event);
        // Optional diagnostic fault: hold the owner only after its claim
        // commits, so the final fence must recover without a duplicate frame.
        const q = event.query;
        if (
          process.env.UNC_LOAD_CHAT_CONTENTION_PROBE &&
          q?.label === "chat#0" &&
          q.transaction !== null
        ) {
          if (
            event.type === "query-start" &&
            q.sql.includes('update "pending_agent_inputs" set "dispatch_claimed_at" = date_trunc')
          )
            probeClaims.add(q.transaction);
          if (
            event.type === "query-end" &&
            q.kind === "commit" &&
            probeClaims.has(q.transaction) &&
            !probeStarted
          ) {
            probeStarted = true;
            operations.track(
              (async () => {
                const client = await env.pool(1).connect();
                try {
                  await client.query("BEGIN");
                  await client.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [
                    must(fixtures[0], "probe task").taskId,
                  ]);
                  await new Promise((resolve) => setTimeout(resolve, 2400));
                  await client.query("COMMIT");
                } finally {
                  client.release();
                }
              })(),
            );
          }
        }
      },
      label: sqlPhaseLabel,
      ...(attribution
        ? {
            tag: (query: string) =>
              /^begin\b/i.test(query.trimStart())
                ? JSON.stringify({
                    stage: stages.get(sqlPhaseLabel()) ?? "entry/complete",
                    source: new Error("transaction source").stack,
                  })
                : undefined,
          }
        : {}),
    });
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    // Seed through an uninstrumented pool: the query latency models the run, not the fixture.
    const seed = drizzle({ client: env.pool(4), relations: appRelations });
    setTestDb(seed);
    resetRuntimeConnectionsForTests();
    // Tasks 0–9: coordinator + 3 workers; tasks 10–29: coordinator + 2 workers.
    const first = await scaffoldTask(seed, { withWorker: false, withoutLifecycle: true });
    const fixtures = [first];
    for (let index = 1; index < 30; index++)
      fixtures.push(
        await scaffoldTask(seed, {
          accountId: first.accountId,
          userId: first.userId,
          withWorker: false,
          withoutLifecycle: true,
        }),
      );
    const runtime = await createTestRuntime(seed, {
      accountId: first.accountId,
      // Keep the loaded host exhausted so pass work stays capacity-refused.
      maxAgents: 64,
    });
    // New runtimes own a zeroed receipt counter. Missing counters exercise
    // legacy-history pruning, whose operation owner depends on arrival order.
    await seed.insert(runtimeSignalReceiptRetention).values({
      runtimeId: runtime.runtimeId,
      completedCount: 0,
    });
    await seed
      .update(tasks)
      .set({ runtimeId: runtime.runtimeId })
      .where(
        inArray(
          tasks.id,
          fixtures.map((f) => f.taskId),
        ),
      );
    const taskForAgent = new Map<string, string>();
    const coordinatorOf = new Map<string, string>();
    const agentIds: number[] = [];
    for (const [taskIndex, fixture] of fixtures.entries()) {
      agentIds.push(fixture.coordinator.id);
      coordinatorOf.set(fixture.taskId, String(fixture.coordinator.id));
      taskForAgent.set(String(fixture.coordinator.id), fixture.taskId);
      for (let worker = 1; worker <= (taskIndex < 10 ? 3 : 2); worker++) {
        const [row] = await seed
          .insert(agents)
          .values({
            taskId: fixture.taskId,
            roleId: fixture.workerRoleId,
            state: "working",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: `/worktrees/${fixture.taskId}/worker-${String(worker)}`,
            branchName: `worker-${String(worker)}`,
            wireName: `worker-${String(worker)}`,
            instanceIndex: worker,
          })
          .returning({ id: agents.id });
        const id = must(row, "load worker").id;
        agentIds.push(id);
        taskForAgent.set(String(id), fixture.taskId);
      }
    }
    expect(agentIds).toHaveLength(100);
    const owners = agentIds.map((id, index) => ({
      agentId: String(id),
      executionGeneration: 1,
      spawnIncarnationId: crypto.randomUUID(),
      turnEpoch: 4,
      pid: 2000 + index,
    }));
    for (const owner of owners) {
      await seed
        .update(agents)
        .set({
          state: "working",
          runtimeId: runtime.runtimeId,
          executionGeneration: 1,
          turnIncarnationId: owner.spawnIncarnationId,
          turnEpoch: 4,
          pid: owner.pid,
        })
        .where(eq(agents.id, Number(owner.agentId)));
      await seedAgentLifecycleProjection(seed, Number(owner.agentId));
    }
    await seed
      .update(runtimes)
      .set({ lastUsageProbeAt: new Date(), worktreeSweepDueAt: new Date(Date.now() + 3_600_000) })
      .where(eq(runtimes.id, runtime.runtimeId));
    setTestDb(db);
    // Label every handled frame; statements outside a label are runtime/other.
    const onSignal = runtimeWebSocketDeps.onSignal;
    // `<op>#<n>` labels one operation instance; its bucket is the `<op>` prefix.
    let signalInstance = 0;
    runtimeWebSocketDeps.onSignal = (signal, ctx) =>
      inSqlPhase(
        `signal:${signal.type}#${String(++signalInstance)}`,
        async () => {
          const startedAt = performance.now();
          measurement.event("operation-start", { op: sqlPhaseLabel(), signalId: ctx.signalId });
          try {
            return await onSignal(signal, ctx);
          } finally {
            measurement.event("operation-end", {
              op: sqlPhaseLabel(),
              signalId: ctx.signalId,
              startedAt,
            });
          }
        },
        {
          absolute: true,
        },
      );
    const measurement = createLoadMeasurement(pool, env.pool(1), rawPath);
    measurement.event("configuration", {
      mode: process.env.UNC_LOAD_DIAG ? "diag" : "normal",
      queryLatencyMs: 10 + Number(process.env.UNC_SQL_BUDGET_EXTRA_LATENCY_MS ?? 0),
      poolMax: 20,
      samplerIntervalMs: 100,
      attributionRule: "transaction-origin",
    });
    // Queued drains retain the requester operation, not the preceding pass's
    // async context. Every statement still belongs to the closed load window.
    const directDrain = drainLanes.runDirectDrain;
    const directDrainSpy = vi
      .spyOn(drainLanes, "runDirectDrain")
      .mockImplementation((agentId, run, opts) => {
        const phase = sqlPhaseLabel();
        return directDrain(agentId, () => inSqlPhase(phase, run, { absolute: true }), opts);
      });
    const backgroundDrain = drainLanes.requestBackgroundDrain;
    const backgroundDrainSpy = vi
      .spyOn(drainLanes, "requestBackgroundDrain")
      .mockImplementation((agentId, request, runner) => {
        const phase = sqlPhaseLabel();
        return backgroundDrain(agentId, request, (...args) =>
          inSqlPhase(phase, () => runner(...args), { absolute: true }),
        );
      });
    // A pass's pending-input stages (ownerless sweep, runtime drain) visit every
    // recipient with chat input and deliver whichever chats arrived since the
    // previous pass, so their cost follows wall-clock chat arrival. Label them
    // apart so the pass gate charges them separately; lane work keeps the label.
    const inPassInputStage = <R>(run: () => Promise<R>): Promise<R> => {
      const phase = sqlPhaseLabel();
      return /^pass#\d+$/.test(phase)
        ? inSqlPhase(`${phase}${PASS_INPUT_STAGES}`, run, { absolute: true })
        : run();
    };
    const runtimeDrain = delivery.drainPendingInputsForRuntime;
    const ownerlessSweep = pendingInputOutbox.sweepOwnerlessPendingInputs;
    const inputStageSpies = [
      vi
        .spyOn(delivery, "drainPendingInputsForRuntime")
        .mockImplementation((...args) => inPassInputStage(() => runtimeDrain(...args))),
      vi
        .spyOn(pendingInputOutbox, "sweepOwnerlessPendingInputs")
        .mockImplementation((...args) => inPassInputStage(() => ownerlessSweep(...args))),
    ];
    const restoreMeasuredLanes = measurement.installLanes();
    const connectionId = crypto.randomUUID(),
      streamEpoch = crypto.randomUUID();
    const completed = new Set<string>(),
      generatedIds = new Set<string>();
    const expectedByTask = new Map<string, string[]>(),
      handledByTask = new Map<string, string[]>();
    const appendOrder = (map: Map<string, string[]>, signal: RuntimeSignal, id: string) => {
      if (!("agentId" in signal)) throw new Error("load frame requires an agent");
      const task = must(taskForAgent.get(signal.agentId), "load task");
      map.set(task, [...(map.get(task) ?? []), id]);
    };
    const server = await startRuntimeWsTestServer({
      afterSignal: (signal, ctx) => {
        completed.add(ctx.signalId);
        if (generatedIds.has(ctx.signalId)) appendOrder(handledByTask, signal, ctx.signalId);
      },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    const pending = new Set<string>(),
      inFlight = new Set<string>();
    const overflow: { id: string; signal: RuntimeSignal }[] = [];
    const ackCounts = new Map<string, number>();
    const chatSendInputs = new Map<number, string[]>();
    // A chat's own drain claims its input in a committed transaction before the
    // SendInput frame, so a pass started after the frame never finds it unclaimed.
    const chatFrames = Array.from({ length: 30 }, () => Promise.withResolvers<undefined>());
    // performance.now() milestones per chat index, dumped when a chat goes missing.
    const chatTimeline = new Map<number, Record<string, number>>();
    const markChat = (index: number, milestone: string) => {
      chatTimeline.set(index, { ...chatTimeline.get(index), [milestone]: performance.now() });
    };
    const producer = { stopped: false };
    const pump = () => {
      while (
        !producer.stopped &&
        inFlight.size < 64 &&
        overflow.length &&
        ws.readyState === WebSocket.OPEN
      ) {
        const item = must(overflow.shift(), "overflow head");
        inFlight.add(item.id);
        ws.send(JSON.stringify(signalEnvelopeSchema.parse(signalEnvelope(item.signal, item.id))));
      }
    };
    const operations = new LoadOperations();
    let timer: ReturnType<typeof setInterval> | undefined;
    let pinger: ReturnType<typeof setInterval> | undefined;
    const quiet = async () => {
      for (let round = 0; round < 100; round++) {
        const before = trace.queries.length;
        await server.settle();
        await flushBackgroundWork();
        if (trace.queries.length === before) return;
      }
      throw new Error("load did not quiesce");
    };
    const inventoryCursors: (number | null)[] = [];
    try {
      ws.on("message", (raw) => {
        const frame = JSON.parse(
          Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8"),
        ) as { kind?: string; commandId?: string };
        const ack = signalAckSchema.safeParse(frame);
        if (ack.success) {
          measurement.event("signal-ack", { signalId: ack.data.signalId });
          ackCounts.set(ack.data.signalId, (ackCounts.get(ack.data.signalId) ?? 0) + 1);
          pending.delete(ack.data.signalId);
          inFlight.delete(ack.data.signalId);
          pump();
        }
        const command = controlPlaneToRuntimeMessageSchema.safeParse(frame);
        if (command.success && command.data.command.type === "SendInput") {
          const marker = /load chat (\d+)\b/.exec(command.data.command.text);
          if (marker)
            measurement.event("chat-frame", {
              index: Number(marker[1]),
              agentId: command.data.command.agentId,
            });
          if (marker) markChat(Number(marker[1]), "frame");
          if (marker) chatFrames[Number(marker[1])]?.resolve(undefined);
          if (marker)
            chatSendInputs.set(Number(marker[1]), [
              ...(chatSendInputs.get(Number(marker[1])) ?? []),
              command.data.command.agentId,
            ]);
        }
        if (command.success && command.data.command.type === "ListAgentIds")
          inventoryCursors.push(command.data.command.after);
        if (frame.kind === "command" && frame.commandId)
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.commandId,
              accepted: true,
              ...(command.success && command.data.command.type === "ListAgentIds"
                ? { result: listAgentIdsResultSchema.parse({ ids: [], next: null }) }
                : {}),
            }),
          );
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
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
          }),
        ),
      );
      await ws.waitForAdmission();
      await quiet();
      trace.start();
      const snapshotStarted = performance.now();
      const snapshotId = crypto.randomUUID();
      ws.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              owners.map((owner) => ({ ...owner, state: "working" })),
              connectionId,
              { streamEpoch, stateSequenceHighWater: 0 },
            ),
            snapshotId,
          ),
        ),
      );
      await waitFor(() => completed.has(snapshotId), { timeout: 30_000 });
      await quiet();
      trace.stop();
      const snapshotInitialization = {
        ...driverCounts(trace.queries, trace.checkouts),
        elapsedMs: Math.round(performance.now() - snapshotStarted),
      };
      console.info(
        "RUNTIME_LOAD_N100_ACTIVE_AGENTS_INITIALIZATION",
        JSON.stringify(snapshotInitialization),
      );
      const session = must(
        localReadySessions().find((s) => s.runtimeId === runtime.runtimeId),
        "load runtime session",
      );
      let skippedClaims = 0;
      // Labels of load-window claim attempts that skipped the wakeup row, mapped
      // to their own `claim-poll#<n>` operation.
      const skippedClaimPolls = new Map<string, string>();
      // A witness `beforeStage` and the attribution hook both run before each stage.
      const runPass = async (poll = 1, beforeStage?: (index: number) => Promise<void>) => {
        await requestDispatch(db, runtime.runtimeId);
        // The claim skips a wakeup row a signal transaction holds; the worker polls again.
        let wakeup: Awaited<ReturnType<typeof claimDueWakeups>>[number] | undefined;
        for (let attempt = 0; attempt < poll && !wakeup; attempt++) {
          if (attempt > 0) {
            skippedClaims++;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const claim = () => claimDueWakeups(db, { localSessions: [session], limit: 1 });
          if (poll === 1) {
            [wakeup] = await claim();
            continue;
          }
          // How many polls a pass needs follows how long signal transactions hold
          // the row, so a skipped poll is charged to `claim-poll`, not the pass.
          const phase = `claim-attempt#${String(attempt)}`;
          [wakeup] = await inSqlPhase(phase, claim);
          if (!wakeup)
            skippedClaimPolls.set(
              `${sqlPhaseLabel()}/${phase}`,
              `claim-poll#${String(skippedClaimPolls.size)}`,
            );
        }
        if (!wakeup) return false;
        const outcome = await runRuntimePass(wakeup, {
          db,
          ...(attribution || beforeStage
            ? {
                beforeStage: async (index: number) => {
                  if (attribution) stages.set(sqlPhaseLabel(), String(index));
                  await beforeStage?.(index);
                },
              }
            : {}),
          ...(attribution
            ? {
                afterStage: () => {
                  stages.set(sqlPhaseLabel(), "boundary");
                  return Promise.resolve();
                },
              }
            : {}),
        });
        await completeWakeup(db, wakeup.runtimeId, wakeup.leaseToken, {
          nextDueAt: outcome.nextDueAt,
          selfRearm: outcome.selfRearm,
          failed: false,
        });
        return true;
      };
      // Handshake and snapshot demand settle before the measured window.
      for (let index = 0; index < 5 && (await runPass()); index++) await quiet();
      await quiet();

      let sequence = 0;
      const emissions = owners.map(() => 0);
      const opCounts = new Map<string, number>();
      const countOp = (label: string) => opCounts.set(label, (opCounts.get(label) ?? 0) + 1);
      let passChain = Promise.resolve();
      const passes: boolean[] = [];
      const chatCaller = (fixture: (typeof fixtures)[number]) => {
        const now = new Date();
        return taskOrchestrationRouter.createCaller({
          db,
          session: {
            session: {
              id: `load-${fixture.taskId}`,
              userId: fixture.userId,
              expiresAt: new Date(now.getTime() + 86_400_000),
              token: "test-token",
              createdAt: now,
              updatedAt: now,
              activeOrganizationId: fixture.accountId,
            },
            user: {
              id: fixture.userId,
              name: "testuser",
              email: "load@test.local",
              emailVerified: true,
              image: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
      };
      // A runtime pings every few seconds; the ping refreshes its connection lease.
      ws.ping();
      pinger = setInterval(() => {
        ws.ping();
      }, 5000);
      await quiet();
      trace.start();
      measurement.setWindow("steady");
      const started = performance.now();
      let frames = 0,
        chats = 0,
        passCount = 0;
      const producerFinished = Promise.withResolvers<undefined>();
      timer = setInterval(() => {
        const elapsed = performance.now() - started;
        // Frame k at k×50ms (20/s) for agent k mod 100.
        while (frames < 600 && frames * 50 <= elapsed) {
          const index = frames % 100;
          const kind = (emissions[index] ?? 0) % 5;
          emissions[index] = (emissions[index] ?? 0) + 1;
          const signal = loadSignal(
            must(owners[index], "load owner"),
            kind,
            streamEpoch,
            () => ++sequence,
          );
          const id = crypto.randomUUID();
          generatedIds.add(id);
          countOp(`signal:${signal.type}`);
          appendOrder(expectedByTask, signal, id);
          measurement.event("signal-generated", {
            signalId: id,
            agentId: "agentId" in signal ? signal.agentId : undefined,
            signalType: signal.type,
          });
          pending.add(id);
          overflow.push({ id, signal });
          frames++;
        }
        // Chat send i at 1s + i×1s to task i.
        while (chats < 30 && 1000 + chats * 1000 <= elapsed) {
          const index = chats++;
          const fixture = must(fixtures[index], "chat task");
          measurement.event("chat-generated", { index });
          markChat(index, "generated");
          countOp("chat");
          operations.track(
            inSqlPhase(
              `chat#${String(index)}`,
              async () => {
                await chatCaller(fixture).sendCoordinatorInput({
                  projectId: fixture.projectId,
                  taskId: fixture.taskId,
                  text: `load chat ${String(index)}`,
                  commandId: crypto.randomUUID(),
                });
                markChat(index, "committed");
              },
              { absolute: true },
            ),
          );
        }
        // Serialized runtime pass j at 2s + j×2s, after every earlier chat's delivery.
        while (passCount < 15 && 2000 + passCount * 2000 <= elapsed) {
          const passIndex = passCount++;
          const earlierChats = chats;
          countOp("pass");
          passChain = passChain.then(async () => {
            await Promise.all(chatFrames.slice(0, earlierChats).map((frame) => frame.promise));
            return inSqlPhase(
              `pass#${String(passIndex)}`,
              async () => {
                operations.throwIfFailed();
                const startedAt = performance.now();
                measurement.event("pass-start", { op: sqlPhaseLabel() });
                try {
                  passes.push(await runPass(100));
                } finally {
                  measurement.event("pass-end", { op: sqlPhaseLabel(), startedAt });
                }
              },
              { absolute: true },
            );
          });
          operations.track(passChain);
        }
        pump();
        if (frames === 600 && chats === 30 && passCount === 15) producerFinished.resolve(undefined);
      }, 10);
      await Promise.race([producerFinished.promise, operations.failed]);
      clearInterval(timer);
      operations.throwIfFailed();
      await waitFor(
        () => {
          operations.throwIfFailed();
          return pending.size === 0;
        },
        { timeout: 120_000, message: "load ACKs" },
      );
      await operations.settle();
      operations.throwIfFailed();
      const resolvedMark = trace.queries.length;
      const resolvedCheckouts = trace.checkouts.length;
      measurement.setWindow("trailing");
      await quiet();
      const elapsedMs = performance.now() - started;
      trace.stop();
      clearInterval(pinger);
      const diag = await measurement.summary();
      if (attribution)
        writeFileSync(
          attribution,
          JSON.stringify({ queries: trace.queries, checkouts: trace.checkouts }),
        );

      await measurement.flush("before-assertions");
      console.info("RUNTIME_LOAD_RAW_REPORT", rawPath);

      // Closed accounting: every statement of the window lands in exactly one bucket.
      // Copies: the witness windows below restart the trace, which clears it in place.
      // A claim attempt's SQL joins its pass, or its `claim-poll` when it skipped.
      const claimOwner = <T extends { label?: string }>(entry: T): T => {
        const at = entry.label?.indexOf("/claim-attempt#") ?? -1;
        if (entry.label === undefined || at < 0) return entry;
        return { ...entry, label: skippedClaimPolls.get(entry.label) ?? entry.label.slice(0, at) };
      };
      // `staged` keeps each pass's pending-input stages under their own label;
      // the closed accounting folds them into the pass.
      const staged = trace.queries.map(claimOwner);
      const window = staged.map(passStageOwner);
      const windowCheckouts = trace.checkouts.map(claimOwner).map(passStageOwner);
      if (skippedClaimPolls.size > 0) opCounts.set("claim-poll", skippedClaimPolls.size);
      const { buckets, instances } = attributeSqlLoadWindow(
        window,
        windowCheckouts,
        resolvedMark,
        resolvedCheckouts,
      );
      const bucketTotal = [...buckets.values()].reduce((n, b) => n + b.statements, 0);
      expect(bucketTotal).toBe(window.length);
      expect([...buckets.values()].reduce((n, b) => n + b.checkouts, 0)).toBe(
        windowCheckouts.length,
      );
      // Every counted operation is a sample; one that issued no SQL counts as 0.
      const perOp: Record<string, LoadOpStats> = {};
      for (const [label, count] of opCounts) {
        const samples = [...instances]
          .filter(([instance]) => instance.startsWith(`${label}#`))
          .map(([, instance]) => instance);
        expect(samples.length, `${label} instances`).toBeLessThanOrEqual(count);
        const statements = [
          ...samples.map((sample) => sample.statements),
          ...Array.from({ length: count - samples.length }, () => 0),
        ];
        perOp[label] = {
          count,
          ...distribution(statements),
          transactions: samples.reduce((n, sample) => n + sample.transactions, 0) / count,
          transactionP95: distribution([
            ...samples.map((sample) => sample.transactions),
            ...Array.from({ length: count - samples.length }, () => 0),
          ]).p95,
          checkouts: samples.reduce((n, sample) => n + sample.checkouts, 0) / count,
          checkoutP95: distribution([
            ...samples.map((sample) => sample.checkouts),
            ...Array.from({ length: count - samples.length }, () => 0),
          ]).p95,
        };
        expect(
          statements.reduce((n, value) => n + value, 0),
          `${label} samples`,
        ).toBe(buckets.get(label)?.statements ?? 0);
      }
      const row: LoadBaselineRow = {
        agents: owners.length,
        tasks: fixtures.length,
        frames,
        chats,
        passes: passes.filter(Boolean).length,
        skippedClaims,
        elapsedMs: Math.round(elapsedMs),
        statements: window.length,
        checkouts: windowCheckouts.length,
        operations: Object.fromEntries(opCounts),
        perOp,
        buckets: Object.fromEntries(buckets),
      };
      const result: LoadResult = { ...row, diagnostics: diag };
      console.info("RUNTIME_LOAD_N100", JSON.stringify({ ...result, snapshotInitialization }));
      if (process.env.UNC_LOAD_REPORT)
        writeFileSync(process.env.UNC_LOAD_REPORT, loadReportMarkdown(result));
      const out = process.env.UNC_SQL_BUDGET_BASELINE;
      if (out) {
        const rows = accumulateSqlBudgetRuns<LoadBaselineRow>(`${out}.load-n100.runs.jsonl`, [row]);
        writeSqlBudgetSection(out, "load-n100", loadBaselineMarkdown(rows));
      }

      // Charge the fixed one-statement cap separately. Keeping each gate SELECT
      // in the calibrated distribution still rejects additional acquisitions.
      const withoutCaps = staged.filter((query) => !isAuthorityLockCap(query.sql));
      expect(authorityCapCount(window)).toBe(
        window.filter((query) => query.sql.includes('from "runtime_authority_gates"')).length,
      );
      const { instances: baseInstances, buckets: baseBuckets } = attributeSqlLoadWindow(
        withoutCaps,
        trace.checkouts.map(claimOwner),
        resolvedMark - authorityCapCount(window.slice(0, resolvedMark)),
        resolvedCheckouts,
      );
      // Each pass's statements by transaction origin, with its pending-input stages' subset.
      const passQueries = new Map<string, { all: typeof window; inputStages: typeof window }>();
      const transactionOrigins = new Map<number, string>();
      for (const query of staged) {
        const label = query.label ?? "";
        if (query.kind === "begin" && query.transaction !== null)
          transactionOrigins.set(query.transaction, label);
        const origin =
          query.transaction === null ? label : (transactionOrigins.get(query.transaction) ?? "");
        if (!origin.startsWith("pass#")) continue;
        const name = passStageOwner({ label: origin }).label;
        const queries = passQueries.get(name) ?? { all: [], inputStages: [] };
        queries.all.push(query);
        if (origin !== name) queries.inputStages.push(query);
        passQueries.set(name, queries);
      }
      // Each long-idle decision owns its task transaction. Do not move this
      // fresh policy read outside that lock or charge per-agent population.
      // A pass may also claim a chat delivery; its input-readiness read adds
      // the resume-owner veto and is not a long-idle decision.
      const assertLongIdlePauseOwners = (queries: DriverTrace["queries"], maximum: number) => {
        const guards = queries.filter(
          (q) =>
            q.sql.startsWith("SELECT (") &&
            q.sql.includes("WITH RECURSIVE applicable") &&
            !q.sql.includes("input_resume_owner"),
        );
        const candidates = new Set(
          queries
            .filter((q) => q.sql.includes("'unsubmitted_result_nudge', 'long_idle_workers_nudge'"))
            .map((q) => q.transaction),
        );
        expect(guards.length, "bounded task-owner pause decisions").toBeLessThanOrEqual(maximum);
        expect(guards.map((q) => q.transaction)).not.toContain(null);
        expect(new Set(guards.map((q) => q.transaction)).size).toBe(guards.length);
        expect(new Set(guards.map((q) => q.transaction))).toEqual(candidates);
        for (const guard of guards) {
          const root = queries.filter((q) => q.transaction === guard.transaction);
          const at = root.indexOf(guard);
          const capacity = root.findIndex(
            (q) => q.sql.includes('from "runtimes"') && q.sql.includes("for no key update"),
          );
          const task = root.findIndex(
            (q) => q.sql.includes('from "tasks"') && q.sql.includes("for no key update"),
          );
          const state = root.findIndex((q) => q.sql.includes('from "task_states"'));
          expect(capacity, "runtime capacity prefix").toBeGreaterThanOrEqual(0);
          expect(task, "task prefix follows capacity").toBeGreaterThan(capacity);
          expect(at, "pause decision follows task lock").toBeGreaterThan(task);
          expect(state, "fresh lifecycle state follows pause decision").toBeGreaterThan(at);
          expect(driverCounts(root, [])).toMatchObject({ begin: 1, commit: 1, rollback: 0 });
        }
      };
      // A pass's pending-input stages read one recipient's input readiness per
      // chat recipient and may take over a chat delivery attempt. Their cost
      // follows chat arrival, so it is bounded per recipient, not by the pin.
      let inputStageClaims = 0;
      const assertPassInputStages = (name: string, queries: DriverTrace["queries"]) => {
        const readiness = queries.filter(
          (q) =>
            q.transaction === null &&
            q.sql.startsWith('select "agents"."id"') &&
            q.sql.includes("input_resume_owner"),
        );
        expect(readiness.length, `${name} input readiness reads`).toBeLessThanOrEqual(
          fixtures.length,
        );
        const attempts = new Set(
          queries.flatMap((q) => (q.transaction === null ? [] : [q.transaction])),
        );
        expect(attempts.size, `${name} pass-owned delivery attempts`).toBeLessThanOrEqual(
          fixtures.length,
        );
        for (const transaction of attempts) {
          const root = queries.filter((q) => q.transaction === transaction);
          const counts = driverCounts(root, []);
          expect(counts.begin, `${name} delivery attempt opens once`).toBe(1);
          expect(counts.commit + counts.rollback, `${name} delivery attempt ends once`).toBe(1);
          expect(
            root.filter(
              (q) => q.sql.includes('from "runtimes"') && q.sql.includes("for no key update"),
            ),
            `${name} delivery attempt takes the runtime capacity lock once`,
          ).toHaveLength(1);
          const claims = root.filter((q) =>
            q.sql.startsWith('update "pending_agent_inputs" set "dispatch_claimed_at"'),
          ).length;
          expect(claims, `${name} delivery attempt claims at most one input`).toBeLessThanOrEqual(
            1,
          );
          inputStageClaims += claims;
        }
      };
      const assertProbeJitScope = (name: string, queries: DriverTrace["queries"]) => {
        const settings = queries.filter((q) => q.sql.includes("set_config('jit', 'off', true)"));
        expect(settings, `${name} maintenance JIT projection`).toHaveLength(1);
        const setting = must(settings[0], "slot-wake JIT projection");
        expect(setting.sql).toMatch(/^select "max_agents", now\(\).*from "runtimes"/);
        expect(setting.transaction).not.toBeNull();
        const root = queries.filter((q) => q.transaction === setting.transaction);
        expect(driverCounts(root), `${name} shared slot-wake transaction`).toMatchObject({
          begin: 1,
          commit: 1,
          rollback: 0,
        });
        expect(root[1]).toBe(setting);
        const maintenance = queries.filter(
          (q) => q.sql.includes("AS cancellations") && q.sql.includes("AS usage_due"),
        );
        expect(maintenance, `${name} exactly one maintenance read before wake`).toEqual([root[2]]);
        const slotRelease = queries.filter(
          (q) => q.sql.includes("AS long_idle") && q.sql.includes("AS dormancy_at"),
        );
        expect(slotRelease, `${name} exactly one unwrapped slot-release read`).toHaveLength(1);
        expect(slotRelease[0]?.transaction).toBeNull();
      };
      const passCosts = [...instances]
        .filter(([name]) => name.startsWith("pass#"))
        .map(([name, sample]) => {
          const { all: queries, inputStages } = passQueries.get(name) ?? {
            all: [],
            inputStages: [],
          };
          assertLongIdlePauseOwners(queries, fixtures.length);
          assertProbeJitScope(name, queries);
          const capacityTransactions = new Set(
            queries
              .filter(
                (query) =>
                  query.sql.includes('from "runtimes"') && query.sql.includes("for no key update"),
              )
              .map((query) => query.transaction),
          );
          const jit = queries.filter((query) => query.sql === "SET LOCAL jit = off");
          // Exactly one SET per physical capacity-lock root, including its savepoints.
          expect(
            jit.map((query) => query.transaction).sort(),
            `${name} transaction-local JIT disable at runtime-lock admission`,
          ).toEqual([...capacityTransactions].sort());
          assertPassInputStages(name, inputStages);
          const inputStageJit = jit.filter((query) => inputStages.includes(query)).length;
          const ownWithoutCaps = baseInstances.get(name)?.statements ?? 0;
          const inputStagesWithoutCaps =
            baseInstances.get(`${name}${PASS_INPUT_STAGES}`)?.statements ?? 0;
          return {
            name,
            statements: sample.statements,
            // Normalize the proven policy cost, not calibrated domain-query headroom.
            base: ownWithoutCaps - (jit.length - inputStageJit),
            caps: sample.statements - ownWithoutCaps - inputStagesWithoutCaps,
            jit: jit.length,
            inputStages: inputStagesWithoutCaps - inputStageJit,
          };
        });
      const basePass = distribution(passCosts.map((sample) => sample.base));
      // Each chat is delivered once, by its own drain or by a pass.
      expect(inputStageClaims, "pass-claimed chat deliveries").toBeLessThanOrEqual(chats);
      const calibratedPerOp = new Map(
        [...opCounts].map(([label, count]) => [
          label,
          [...baseInstances]
            .filter(([name]) => name.startsWith(`${label}#`))
            .reduce((total, [, sample]) => total + sample.statements, 0) / count,
        ]),
      );
      const receiptContention = receiptContentionCost(window.slice(0, resolvedMark));
      const chatContention = chatContentionCost(window, resolvedMark);
      const chatContentionStatements = [...chatContention.values()].reduce(
        (sum, cost) => sum + cost,
        0,
      );
      if (process.env.UNC_LOAD_CHAT_CONTENTION_PROBE)
        expect(chatContention.get("chat#0")).toBeGreaterThan(0);
      console.info(
        "RUNTIME_CHAT_CONTENTION_COST",
        JSON.stringify({
          statements: chatContentionStatements,
          operations: Object.fromEntries(chatContention),
        }),
      );
      console.info(
        "RUNTIME_GATE_CAP_COST",
        JSON.stringify({
          statements: authorityCapCount(window),
          calibratedStatements: withoutCaps.length,
          calibratedPerOp: Object.fromEntries(calibratedPerOp),
          receiptContention: Object.fromEntries(receiptContention),
        }),
      );

      const perOpPin = (label: string) =>
        label === "claim-poll"
          ? RUNTIME_LOAD_N100_CLAIM_POLL_STATEMENTS
          : must(RUNTIME_LOAD_N100_BUDGETS.perOp[label], `pinned ${label}`);
      for (const label of Object.keys(perOp)) {
        const pin = perOpPin(label);
        if (must(calibratedPerOp.get(label), "calibrated mean") > pin)
          console.info(
            "RUNTIME_LOAD_OVER_BUDGET_SAMPLES",
            JSON.stringify(overBudgetSampleFamilies(window, resolvedMark, label, pin)),
          );
      }

      // Correctness: one ACK per frame, per-task order, one SendInput per chat input.
      expect(frames).toBe(600);
      expect(ackCounts.size).toBe(generatedIds.size);
      for (const id of generatedIds) expect(ackCounts.get(id)).toBe(1);
      expect(overflow).toEqual([]);
      expect(inFlight.size).toBe(0);
      for (const [task, order] of expectedByTask) expect(handledByTask.get(task)).toEqual(order);
      expect(passes).toEqual(Array.from({ length: 15 }, () => true));
      await dumpMissingChats({
        db: seed,
        fixtures,
        coordinatorOf,
        chatSendInputs,
        chatTimeline,
        started,
      });
      for (let index = 0; index < 30; index++) {
        const fixture = must(fixtures[index], "chat task");
        expect(chatSendInputs.get(index)).toEqual([coordinatorOf.get(fixture.taskId)]);
      }
      const envelope = SCHEDULER_DEMAND_LOAD_BUDGETS;
      expect(window.length, "closed demand load statements").toBeLessThanOrEqual(
        envelope.statements,
      );
      expect(windowCheckouts.length, "closed demand load checkouts").toBeLessThanOrEqual(
        envelope.checkouts,
      );
      const measuredPass = must(perOp.pass, "pass distribution");
      console.info("SCHEDULER_GATE_CAP_COST", JSON.stringify({ passCosts, basePass }));
      for (const key of ["mean", "p95"] as const)
        expect(
          basePass[key],
          `scheduler pass ${key}, gate caps and admission JIT separately charged`,
        ).toBeLessThanOrEqual(envelope.pass[key]);
      for (const key of ["transactions", "checkouts"] as const)
        expect(measuredPass[key], `scheduler pass ${key}`).toBeLessThanOrEqual(envelope.pass[key]);
      // The 15-pass transaction and checkout peaks follow stage-2 candidate grouping
      // under wall-clock arrival. They are reported here; the witness windows below
      // gate pass cost.
      if (
        measuredPass.checkoutP95 > envelope.diagnostics.passCheckoutP95 ||
        measuredPass.transactionP95 > envelope.diagnostics.passTransactionP95
      ) {
        const passes = [...instances].filter(([instance]) => instance.startsWith("pass#"));
        console.info(
          "RUNTIME_LOAD_N100_PASS_PEAK_DIAGNOSTIC",
          JSON.stringify({
            checkoutP95: measuredPass.checkoutP95,
            checkoutReference: envelope.diagnostics.passCheckoutP95,
            transactionP95: measuredPass.transactionP95,
            transactionReference: envelope.diagnostics.passTransactionP95,
            perPassCheckouts: Object.fromEntries(
              passes.map(([instance, sample]) => [instance, sample.checkouts]),
            ),
            perPassTransactions: Object.fromEntries(
              passes.map(([instance, sample]) => [instance, sample.transactions]),
            ),
          }),
        );
      }
      const budgets = RUNTIME_LOAD_N100_BUDGETS;
      if (
        must(calibratedPerOp.get("chat"), "calibrated chat mean") >
        must(budgets.perOp.chat, "chat pin")
      ) {
        const baseline = JSON.parse(
          readFileSync(new URL("./runtime-load-chat-families.json", import.meta.url), "utf8"),
        ) as { chats: number; families: { sql: string; count: number }[] };
        console.info(
          formatSqlFamilyDeltas(window, resolvedMark, baseline.families, baseline.chats, chats),
        );
      }
      expect(
        withoutCaps.length,
        "N=100 total statements, gate caps separately charged",
      ).toBeLessThanOrEqual(budgets.total.statements);
      expect(row.checkouts, "N=100 total checkouts").toBeLessThanOrEqual(budgets.total.checkouts);
      for (const [label, mean] of calibratedPerOp)
        expect(
          mean -
            (label === "chat" ? chatContentionStatements / chats : 0) -
            (receiptContention.get(label) ?? 0) / must(opCounts.get(label), "operation count"),
          `mean statements per ${label}, gate caps and proven contention separately charged`,
        ).toBeLessThanOrEqual(perOpPin(label));
      for (const [name, entry] of baseBuckets)
        // The `claim-poll` bucket is its poll count times the exact per-poll pin gated above.
        if (name !== "claim-poll")
          expect(
            entry.statements,
            `bucket ${name}, gate caps separately charged`,
          ).toBeLessThanOrEqual(must(budgets.buckets[name], `pinned bucket ${name}`));

      // Deterministic scheduler-pass witnesses on the settled fixture. Fixture
      // writes use the uninstrumented seed pool; each window holds one runPass().
      measurement.setWindow("witness");
      const witnessPins = SCHEDULER_PASS_WITNESS_BUDGETS;
      await seed
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date(), worktreeSweepDueAt: new Date(Date.now() + 3_600_000) })
        .where(eq(runtimes.id, runtime.runtimeId));
      const longIdleCandidates = async () =>
        (
          await readSchedulerLongIdleWorkersCandidates(seed, {
            after: null,
            now: new Date(),
            runtimeId: runtime.runtimeId,
          })
        ).map((row) => row.taskId);
      const witnessWindow = async (
        name: string,
        beforeStage?: (index: number) => Promise<void>,
      ) => {
        const label = `witness:${name}`;
        // The pong refreshes the runtime lease; it settles before the window opens.
        ws.ping();
        await quiet();
        trace.start();
        const claimed = await inSqlPhase(label, () => runPass(1, beforeStage), {
          absolute: true,
        });
        await quiet();
        trace.stop();
        expect(claimed, `${label} claim`).toBe(true);
        const queries = [...trace.queries],
          checkouts = [...trace.checkouts];
        const owned = (entry?: string) => entry === label || !!entry?.startsWith(`${label}/`);
        expect(
          queries
            .filter((query) => !owned(query.label))
            .map((query) => query.label ?? "unlabelled"),
          `${label} closed statements`,
        ).toEqual([]);
        expect(
          checkouts
            .filter((checkout) => !owned(checkout.label))
            .map((c) => c.label ?? "unlabelled"),
          `${label} closed checkouts`,
        ).toEqual([]);
        assertProbeJitScope(label, queries);
        return { label, queries, checkouts };
      };
      const settledLongIdle = await longIdleCandidates();
      expect(settledLongIdle, "settled long-idle candidates").toEqual([]);
      const settled = await witnessWindow("settled");
      expect(fixedWindowViolations(settled, witnessPins.settled), "settled pass").toEqual([]);
      expect(driverCounts(settled.queries, settled.checkouts)).toMatchObject({
        begin: 4,
        commit: 4,
        rollback: 0,
        savepoint: 0,
        release: 0,
      });
      expect(taskPauseGuardCounts(settled.queries)).toMatchObject({
        applicability: 0,
        stopBatches: 0,
        ownerBatches: 0,
      });

      // Negative witnesses: one added SELECT or connection acquisition fails the gate.
      const extraSelect = await witnessWindow("extra-select", async (index) => {
        if (index === 1) await db.execute(sql`SELECT 1`);
      });
      expect(fixedWindowViolations(extraSelect, witnessPins.settled)).toEqual([
        "statements 58 ≠ 57",
        "checkouts 42 ≠ 41",
      ]);
      const extraCheckout = await witnessWindow("extra-checkout", async (index) => {
        if (index === 1) (await pool.connect()).release();
      });
      expect(fixedWindowViolations(extraCheckout, witnessPins.settled)).toEqual([
        "checkouts 42 ≠ 41",
      ]);

      // Known stage-2 wave: three refused candidates, idle clocks far below the
      // ten-minute threshold. Task 20's coordinator has no runtime idle event, so
      // its newest runtime state stays `working`.
      const threeWorkers = must(fixtures[0], "three-worker task"),
        twoWorkers = must(fixtures[10], "two-worker task"),
        coordinatorNotIdle = must(fixtures[20], "coordinator-not-idle task");
      for (const fixture of [threeWorkers, twoWorkers, coordinatorNotIdle]) {
        const members = await seed
          .update(agents)
          .set({ state: "idle" })
          .where(eq(agents.taskId, fixture.taskId))
          .returning({ id: agents.id, wireName: agents.wireName });
        expect(members).toHaveLength(fixture === threeWorkers ? 4 : 3);
        for (const member of members) {
          if (fixture === coordinatorNotIdle && member.wireName === "coordinator") continue;
          await seed.insert(events).values({
            id: ulid(),
            taskId: fixture.taskId,
            agentId: member.id,
            eventType: "AgentStateChanged",
            source: "runtime",
            payload: {
              type: "AgentStateChanged",
              agentId: String(member.id),
              state: { newState: "idle" },
            },
          });
        }
      }
      const waveTasks = [threeWorkers, twoWorkers, coordinatorNotIdle].map((f) => f.taskId);
      expect(await longIdleCandidates(), "wave candidates").toEqual([...waveTasks].sort());
      const nudgeOutcomes: [string, boolean][] = [];
      const fireLongIdle = longIdleWorkers.maybeFireLongIdleWorkersNudge;
      const longIdleSpy = vi
        .spyOn(longIdleWorkers, "maybeFireLongIdleWorkersNudge")
        .mockImplementation((handle, taskId, now) =>
          inSqlPhase(`candidate:${taskId}`, async () => {
            const fired = await fireLongIdle(handle, taskId, now);
            nudgeOutcomes.push([taskId, fired]);
            return fired;
          }),
        );
      let wave: Awaited<ReturnType<typeof witnessWindow>>;
      try {
        wave = await witnessWindow("wave");
      } finally {
        longIdleSpy.mockRestore();
      }
      expect(nudgeOutcomes.sort(([a], [b]) => a.localeCompare(b))).toEqual(
        [...waveTasks].sort().map((taskId) => [taskId, false]),
      );
      const nudges = await seed
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            inArray(events.taskId, waveTasks),
            eq(events.eventType, "SystemInput"),
            sql`${events.payload}->>'kind' = 'long_idle_workers_nudge'`,
          ),
        );
      expect(nudges, "wave nudges").toEqual([]);
      const part = (label: string) => ({
        queries: wave.queries.filter((query) => query.label === label),
        checkouts: wave.checkouts.filter((checkout) => checkout.label === label),
      });
      const candidatePins = witnessPins.candidates;
      for (const [fixture, pin] of [
        [threeWorkers, candidatePins.threeIdleWorkers],
        [twoWorkers, candidatePins.twoIdleWorkers],
        [coordinatorNotIdle, candidatePins.coordinatorNotIdle],
      ] as const) {
        const candidate = part(`${wave.label}/candidate:${fixture.taskId}`);
        expect(fixedWindowViolations(candidate, pin), `wave candidate ${fixture.taskId}`).toEqual(
          [],
        );
        expect(taskPauseGuardCounts(candidate.queries)).toMatchObject({
          applicability: 1,
          advisory: 0,
        });
        // BEGIN/capacity admission precede the nested candidate label, so inspect
        // its complete physical root for prefix and commit ownership.
        const decision = candidate.queries.find((q) => q.transaction !== null);
        expect(decision).toBeDefined();
        const root = wave.queries.filter((q) => q.transaction === decision?.transaction);
        assertLongIdlePauseOwners(root, 1);
      }
      expect(fixedWindowViolations(part(wave.label), witnessPins.waveBase), "wave base").toEqual(
        [],
      );
      expect(fixedWindowViolations(wave, witnessPins.wave), "wave total").toEqual([]);
      expect(driverCounts(wave.queries, wave.checkouts)).toMatchObject({
        begin: 7,
        commit: 7,
        rollback: 0,
        savepoint: 0,
        release: 0,
      });
      const candidateTotal = Object.values(candidatePins).reduce(
        (n, pin) => ({
          statements: n.statements + pin.statements,
          checkouts: n.checkouts + pin.checkouts,
        }),
        witnessPins.waveBase,
      );
      expect(candidateTotal, "wave pins compose").toEqual(witnessPins.wave);
      // Normal-pass accounting excludes inventory work. Exercise the independent
      // service pass after trace.stop(), without charging it to normal load.
      expect(inventoryCursors).toEqual([]);
      const servicePass = async () => {
        await requestDispatch(db, runtime.runtimeId, { lane: "service" });
        const [serviceWakeup] = await claimDueWakeups(db, {
          lane: "service",
          localSessions: [session],
          limit: 1,
        });
        if (!serviceWakeup) throw new Error("missing service wakeup");
        const serviceResult = await runRuntimeServicePass(serviceWakeup, { db });
        await completeWakeup(db, serviceWakeup.runtimeId, serviceWakeup.leaseToken, {
          lane: "service",
          nextDueAt: serviceResult.nextDueAt,
          failed: false,
        });
      };
      await db
        .update(runtimes)
        .set({ worktreeSweepDueAt: null })
        .where(eq(runtimes.id, runtime.runtimeId));
      await servicePass();
      expect(inventoryCursors).toEqual([null]);
      await servicePass();
      expect(inventoryCursors).toEqual([null]);
    } finally {
      producer.stopped = true;
      if (timer) clearInterval(timer);
      if (pinger) clearInterval(pinger);
      await operations.settle();
      // The append-only journal already contains setup evidence even when a wait rejects.
      try {
        await measurement.flush("before-cleanup");
      } catch (error) {
        console.error("load evidence flush", error);
      }
      try {
        await measurement.stop();
      } catch (error) {
        console.error("load evidence stop", error);
      }
      directDrainSpy.mockRestore();
      backgroundDrainSpy.mockRestore();
      for (const spy of inputStageSpies) spy.mockRestore();
      restoreMeasuredLanes();
      Error.stackTraceLimit = previousStackLimit;
      trace.stop();
      runtimeWebSocketDeps.onSignal = onSignal;
      ws.terminate();
      await server.close();
      resetRuntimeConnectionsForTests();
      setTestDb(null);
      await env.destroy();
    }
  }, 600_000);
});

/**
 * Separate only witnessed SKIP LOCKED/positive probe/rollback receipt attempts
 * from the successful-attempt mean. Closed total and bucket limits still
 * include every statement, including retries and existence probes.
 */
function receiptContentionCost(queries: readonly SqlQuery[]) {
  const transactions = new Map<number, SqlQuery[]>();
  for (const query of queries) {
    if (query.transaction === null) continue;
    const root = transactions.get(query.transaction);
    if (root) root.push(query);
    else if (query.kind === "begin" && query.label?.startsWith("signal:"))
      transactions.set(query.transaction, [query]);
  }
  const costs = new Map<string, number>();
  for (const rows of transactions.values()) {
    const [claim, probe, rollback] = rows.slice(-3);
    if (
      rollback?.kind !== "rollback" ||
      /^rollback\s+to\b/i.test(rollback.sql) ||
      rollback.completedAt === undefined ||
      claim?.rowCount !== 0 ||
      probe?.rowCount !== 1 ||
      rows.some((q) => q.errorCode !== undefined) ||
      !rows.some((q) => /^insert into "runtime_signal_receipts"/i.test(q.sql))
    )
      continue;
    const task =
      /^select .* from "tasks".*for no key update of "tasks" skip locked$/i.test(claim.sql) &&
      /^select "tasks"\."id" from "tasks" inner join "projects"/i.test(probe.sql);
    const capacity =
      /^select .* from "runtimes".*for no key update skip locked$/i.test(claim.sql) &&
      /^select "id" from "runtimes"/i.test(probe.sql);
    if (!task && !capacity) continue;
    const owner = must(rows[0]?.label?.split("#")[0], "receipt attempt owner");
    costs.set(
      owner,
      (costs.get(owner) ?? 0) + rows.filter((query) => !isAuthorityLockCap(query.sql)).length,
    );
  }
  return costs;
}

/**
 * Charge proven pre-socket contention separately, without changing normal pins
 * or removing any SQL from closed totals. Only N100's plain user-input shapes
 * qualify; a new recovery shape must establish its own bound.
 */
function chatContentionCost(queries: readonly SqlQuery[], resolvedMark: number) {
  const transactions = new Map<number, { owner: string; queries: SqlQuery[] }>();
  const operations = new Map<string, SqlQuery[]>();
  for (const [index, query] of queries.entries()) {
    let owner = index < resolvedMark ? (query.label ?? "runtime/other") : "trailing";
    if (query.transaction !== null) {
      if (query.kind === "begin") transactions.set(query.transaction, { owner, queries: [] });
      const transaction = must(transactions.get(query.transaction), "contention BEGIN origin");
      owner = transaction.owner;
      transaction.queries.push(query);
    }
    if (owner.startsWith("chat#")) {
      const rows = operations.get(owner) ?? [];
      rows.push(query);
      operations.set(owner, rows);
    }
  }
  const baseCost = (rows: readonly SqlQuery[]) =>
    rows.filter((q) => !isAuthorityLockCap(q.sql)).length;
  const rootEnd = (rows: readonly SqlQuery[], kind: "commit" | "rollback") =>
    rows.at(-1)?.kind === kind && !/^rollback\s+to\b/i.test(rows.at(-1)?.sql ?? "");
  const claim = (rows: readonly SqlQuery[]) =>
    rows.some((q) =>
      q.sql.includes('update "pending_agent_inputs" set "dispatch_claimed_at" = date_trunc'),
    );
  const clear = (rows: readonly SqlQuery[]) =>
    rows.some((q) =>
      /update "pending_agent_inputs" set "dispatch_claimed_at" = \$\d+, "delivery_attempt_id" = \$\d+, "sent_spawn_incarnation_id" = \$\d+/.test(
        q.sql,
      ),
    );
  const costs = new Map<string, number>();
  for (const [owner, rows] of operations) {
    const owned = [...transactions.values()]
      .filter((tx) => tx.owner === owner)
      .map((tx) => tx.queries);
    let cost = 0,
      admissions = 0,
      finals = 0;
    let failedFinal: SqlQuery[] | undefined;
    for (const tx of owned) {
      const errors = tx.filter((q) => q.error !== undefined);
      if (!rootEnd(tx, "rollback") || errors.length !== 1) continue;
      const failure = must(errors[0], "failed query");
      if (failure.errorCode !== "55P03" && failure.errorCode !== "40P01") continue;
      if (!tx.some((q) => isAuthorityLockCap(q.sql))) continue;
      const admission = tx.some((q) =>
        q.sql.startsWith('select "id", "inbox_delivery_id" from "tasks"'),
      );
      const final = tx.some((q) => q.sql.startsWith('select "id" from "tasks"'));
      if (admission === final) continue;
      // A failed fence has at most BEGIN + cap + gate + authority + task +
      // state + recipient + row + effects + ROLLBACK (nine without the cap).
      expect(baseCost(tx), `${owner} failed delivery transaction`).toBeLessThanOrEqual(
        admission ? 10 : 9,
      );
      cost += baseCost(tx);
      if (admission) admissions++;
      else {
        finals++;
        failedFinal = tx;
      }
    }
    expect(admissions, `${owner} admission retries`).toBeLessThanOrEqual(3);
    expect(finals, `${owner} final-fence recovery`).toBeLessThanOrEqual(1);
    if (finals) {
      const claims = owned.filter((tx) => rootEnd(tx, "commit") && claim(tx));
      const clears = owned.filter((tx) => rootEnd(tx, "commit") && clear(tx));
      const preflights = rows.filter(
        (q) => q.transaction === null && q.sql.includes("SELECT c.id FROM pending_agent_inputs"),
      );
      expect(claims, `${owner} original and recovered claim`).toHaveLength(2);
      expect(clears, `${owner} exact claim clear`).toHaveLength(1);
      expect(preflights, `${owner} original and recovered preflight`).toHaveLength(2);
      const firstClaim = must(claims[0], "original claim");
      const recoveredClaim = must(claims[1], "recovered claim");
      const failedFence = must(failedFinal, "failed final fence");
      const cleared = must(clears[0], "claim cleanup");
      const at = (tx: readonly SqlQuery[]) => rows.indexOf(must(tx[0], "transaction start"));
      expect(at(firstClaim)).toBeLessThan(at(failedFence));
      expect(at(failedFence)).toBeLessThan(at(cleared));
      expect(at(cleared)).toBeLessThan(rows.indexOf(must(preflights[1], "recovery preflight")));
      expect(rows.indexOf(must(preflights[1], "recovery preflight"))).toBeLessThan(
        at(recoveredClaim),
      );
      const duplicateClaim = baseCost(firstClaim);
      const cleanup = baseCost(must(clears[0], "claim cleanup"));
      // BEGIN + cap + gate + authority + task + state + recipient +
      // pause + row + effects + claim + COMMIT, eleven without the cap.
      expect(duplicateClaim, `${owner} duplicate claim cost`).toBeLessThanOrEqual(11);
      expect(cleanup, `${owner} cleanup cost`).toBeLessThanOrEqual(6);
      cost += duplicateClaim + cleanup + 1;
    }
    if (cost) costs.set(owner, cost);
  }
  return costs;
}

/**
 * Failure-only evidence follows BEGIN ownership and stays bounded even for wide
 * SQL. The pin is a mean with gate caps charged separately, so samples compare
 * on their cap-less count and the costliest come first: a single retried
 * operation is what pushes a mean over, and it must not hide behind ordinary
 * samples. Families rank by count, and each sample reports its transactions.
 */
function overBudgetSampleFamilies(
  queries: readonly SqlQuery[],
  resolvedMark: number,
  owner: string,
  pin: number,
) {
  const origins = new Map<number, { label: string; measured: boolean }>();
  const samples = new Map<string, { sql: string[]; caps: number; transactions: Set<number> }>();
  for (const [index, query] of queries.entries()) {
    let origin = { label: query.label ?? "runtime/other", measured: index < resolvedMark };
    if (query.transaction !== null) {
      if (query.kind === "begin") origins.set(query.transaction, origin);
      origin = must(origins.get(query.transaction), "sample BEGIN origin");
    }
    if (!origin.measured || !origin.label.startsWith(`${owner}#`)) continue;
    const sample = samples.get(origin.label) ?? { sql: [], caps: 0, transactions: new Set() };
    sample.sql.push(normalizeSql(query.sql));
    if (isAuthorityLockCap(query.sql)) sample.caps += 1;
    if (query.transaction !== null) sample.transactions.add(query.transaction);
    samples.set(origin.label, sample);
  }
  const over = [...samples]
    .map(([instance, sample]) => ({ instance, ...sample, base: sample.sql.length - sample.caps }))
    .filter((sample) => sample.base > pin)
    .sort((a, b) => b.base - a.base || b.transactions.size - a.transactions.size);
  return {
    owner,
    pin,
    sampleCount: over.length,
    omittedSamples: Math.max(0, over.length - 5),
    samples: over.slice(0, 5).map((sample) => {
      const families = new Map<string, number>();
      for (const sql of sample.sql) families.set(sql, (families.get(sql) ?? 0) + 1);
      const ranked = [...families].sort(([, a], [, b]) => b - a);
      return {
        instance: sample.instance,
        statements: sample.sql.length,
        calibratedStatements: sample.base,
        caps: sample.caps,
        transactions: sample.transactions.size,
        omittedFamilies: Math.max(0, ranked.length - 15),
        families: ranked.slice(0, 15).map(([sql, count]) => ({
          sql: sql.length > 240 ? `${sql.slice(0, 240)}…` : sql,
          count,
        })),
      };
    }),
  };
}

/** Mismatches of a quiesced witness window against its exact statement/checkout pin. */
function fixedWindowViolations(
  window: { queries: readonly SqlQuery[]; checkouts: readonly SqlCheckout[] },
  expected: { statements: number; checkouts: number },
): string[] {
  return [
    ...(window.queries.length === expected.statements
      ? []
      : [`statements ${String(window.queries.length)} ≠ ${String(expected.statements)}`]),
    ...(window.checkouts.length === expected.checkouts
      ? []
      : [`checkouts ${String(window.checkouts.length)} ≠ ${String(expected.checkouts)}`]),
  ];
}

/** Mean, p50, p95 (sorted index ⌊n·q⌋) and max of a sample. */
function distribution(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  return {
    mean: values.reduce((a, b) => a + b, 0) / Math.max(1, values.length),
    p50: at(0.5),
    p95: at(0.95),
    max: sorted.at(-1) ?? 0,
  };
}

/** SQL of one operation type: `count` operations, statement distribution, mean transactions. */
interface LoadOpStats {
  count: number;
  mean: number;
  p50: number;
  p95: number;
  max: number;
  transactions: number;
  transactionP95: number;
  checkouts: number;
  checkoutP95: number;
}

interface LoadResult {
  agents: number;
  tasks: number;
  frames: number;
  chats: number;
  passes: number;
  skippedClaims: number;
  elapsedMs: number;
  statements: number;
  checkouts: number;
  operations: Record<string, number>;
  perOp: Record<string, LoadOpStats>;
  buckets: Record<string, { statements: number; transactions: number; checkouts: number }>;
  diagnostics?: Pick<
    Awaited<ReturnType<ReturnType<typeof installLoadDiagnostics>["summary"]>>,
    "poolCheckoutMs" | "types" | "topLockWaits"
  >;
}

function loadReportMarkdown(result: LoadResult): string {
  const ms = (value: { mean: number; p95: number; max: number }) =>
    `${value.mean.toFixed(1)} / ${value.p95.toFixed(1)} / ${value.max.toFixed(1)}`;
  const lines = [
    "# N=100 runtime load baseline",
    "",
    `${String(result.agents)} agents across ${String(result.tasks)} tasks on one runtime, 10ms query latency, pool 20, 64-frame window:`,
    `${String(result.frames)} signal frames at 20/s, ${String(result.chats)} chat sends (1/s), ${String(result.passes)} serialized runtime passes (every 2s; ${String(result.skippedClaims)} claim polls skipped a wakeup row a signal held).`,
    `Window: ${String(result.statements)} statements, ${String(result.checkouts)} pool checkouts, ${String(result.elapsedMs)}ms until quiet.`,
    "Wall-clock numbers are informational; only SQL per operation is pinned (`RUNTIME_LOAD_N100_BUDGETS`).",
    "",
    "## SQL per operation",
    "",
    ...loadOpTable(result.perOp, (op) => [
      String(op.count),
      op.mean.toFixed(1),
      String(op.p50),
      String(op.p95),
      String(op.max),
      op.transactions.toFixed(1),
    ]),
    "",
    "## Transactions and checkouts per operation",
    "",
    "| operation | mean transactions | p95 transactions | mean checkouts | p95 checkouts |",
    "|---|---|---|---|---|",
    ...Object.entries(result.perOp).map(
      ([label, op]) =>
        `| ${label} | ${op.transactions.toFixed(1)} | ${String(op.transactionP95)} | ${op.checkouts.toFixed(1)} | ${String(op.checkoutP95)} |`,
    ),
    "",
    "## Closed accounting",
    "",
    "Transactions stay with their opening operation/window through COMMIT. `trailing` contains only work begun after every ACK, chat and pass resolved, until quiet.",
    "",
    "| bucket | statements | transactions | checkouts |",
    "|---|---|---|---|",
    ...Object.entries(result.buckets)
      .sort((a, b) => b[1].statements - a[1].statements)
      .map(
        ([name, b]) =>
          `| ${name} | ${String(b.statements)} | ${String(b.transactions)} | ${String(b.checkouts)} |`,
      ),
  ];
  const diag = result.diagnostics;
  if (diag) {
    lines.push(
      "",
      "## Pool checkout wait (ms, mean / p95 / max)",
      "",
      ms(diag.poolCheckoutMs),
      "",
      "## Handler time by signal (ms, mean / p95 / max)",
      "",
      "| signal | count | handler | lane | transaction |",
      "|---|---|---|---|---|",
      ...Object.entries(diag.types).map(
        ([type, t]) =>
          `| ${type} | ${String(t.count)} | ${ms(t.handlerMs)} | ${ms(t.laneMs)} | ${ms(t.transactionMs)} |`,
      ),
      "",
      "## Top lock-wait statements (100ms samples)",
      "",
      "| samples | target | waiting statement | top blockers |",
      "|---|---|---|---|",
      ...diag.topLockWaits.map(
        (w) =>
          `| ${String(w.samples)} | ${w.target} | \`${w.statement.replace(/\|/g, "\\|")}\` | ${w.blockers.map((b) => `${String(b.samples)}× \`${b.statement.replace(/\|/g, "\\|")}\``).join("<br>") || "—"} |`,
      ),
    );
    if (!diag.topLockWaits.length) lines.push("| 0 | — | no lock waits sampled | — |");
  } else lines.push("", "Run with `UNC_LOAD_DIAG=1` for checkout wait and lock-wait samples.");
  return `${lines.join("\n")}\n`;
}

/** `| operation | count | mean | p50 | p95 | max | transactions |` rows, costliest mean first. */
function loadOpTable(
  perOp: Record<string, LoadOpStats>,
  cells: (op: LoadOpStats, label: string) => string[],
): string[] {
  return [
    "| operation | count | mean statements | p50 | p95 | max | mean transactions |",
    "|---|---|---|---|---|---|---|",
    ...Object.entries(perOp)
      .sort((a, b) => b[1].mean - a[1].mean)
      .map(([label, op]) => `| ${label} | ${cells(op, label).join(" | ")} |`),
  ];
}

type LoadBaselineRow = Omit<LoadResult, "diagnostics">;

/** The `load-n100` section of `SQL_BUDGETS.md`: ranges across accumulated runs. */
function loadBaselineMarkdown(rows: readonly LoadBaselineRow[]): string {
  const last = must(rows.at(-1), "load run");
  const range = (values: number[], digits = 0) => {
    const min = Math.min(...values);
    const max = Math.max(...values);
    return min === max ? min.toFixed(digits) : `${min.toFixed(digits)}–${max.toFixed(digits)}`;
  };
  const opValues = (label: string, pick: (op: LoadOpStats) => number) =>
    rows.flatMap((row) => (row.perOp[label] ? [pick(row.perOp[label])] : []));
  const bucketNames = [...new Set(rows.flatMap((row) => Object.keys(row.buckets)))];
  const bucketValues = (name: string, pick: (b: LoadResult["buckets"][string]) => number) =>
    rows.map((row) => (row.buckets[name] ? pick(row.buckets[name]) : 0));
  return [
    "## Runtime load, N=100",
    "",
    `${String(last.agents)} agents across ${String(last.tasks)} tasks on one runtime, 10ms query latency, pool 20: ${String(last.frames)} signal frames at 20/s, ${String(last.chats)} chat sends (1/s), ${String(last.passes)} serialized runtime passes (every 2s). Ranges over ${String(rows.length)} runs. Per-op mean and every bucket are pinned in \`RUNTIME_LOAD_N100_BUDGETS\`; wall-clock numbers, checkout wait and lock waits are in the \`UNC_LOAD_REPORT\` artifact.`,
    "",
    "### SQL per operation",
    "",
    ...loadOpTable(last.perOp, (op, label) => [
      String(op.count),
      range(
        opValues(label, (o) => o.mean),
        1,
      ),
      range(opValues(label, (o) => o.p50)),
      range(opValues(label, (o) => o.p95)),
      range(opValues(label, (o) => o.max)),
      range(
        opValues(label, (o) => o.transactions),
        1,
      ),
    ]),
    "",
    "### Closed accounting",
    "",
    "Statements by bucket until every ACK, chat and pass resolved; `trailing` is everything after, until quiet. A bucket absent from a run counts as 0.",
    "",
    "| bucket | statements | transactions | checkouts |",
    "|---|---|---|---|",
    ...bucketNames
      .sort(
        (a, b) =>
          Math.max(...bucketValues(b, (x) => x.statements)) -
          Math.max(...bucketValues(a, (x) => x.statements)),
      )
      .map(
        (name) =>
          `| ${name} | ${range(bucketValues(name, (b) => b.statements))} | ${range(bucketValues(name, (b) => b.transactions))} | ${range(bucketValues(name, (b) => b.checkouts))} |`,
      ),
    `| total | ${range(rows.map((row) => row.statements))} | | ${range(rows.map((row) => row.checkouts))} |`,
    "",
    `Claim polls that skipped a wakeup row a signal held: ${range(rows.map((row) => row.skippedClaims))}.`,
  ].join("\n");
}

/**
 * One load frame for `owner` by emission kind: 0 working, 1 idle, 2 InputSent,
 * 3 ExternalMcpCall, 4 WorktreeChanged. Ordered kinds take the next stream sequence.
 */
/**
 * The load test's chat assertion only says a `SendInput` is missing. Under CI
 * co-load that has happened without reproducing locally, so before the
 * assertion each missing chat dumps what holds it: its coordinator's pending
 * rows (claimed or not), the coordinator row, the drain lane and the chat's
 * milestones relative to the load start.
 */
async function dumpMissingChats(input: {
  db: AppDb;
  fixtures: readonly { taskId: string }[];
  coordinatorOf: ReadonlyMap<string, string>;
  chatSendInputs: ReadonlyMap<number, readonly string[]>;
  chatTimeline: ReadonlyMap<number, Readonly<Record<string, number>>>;
  started: number;
}): Promise<void> {
  const truncate = <T>(_key: string, value: T): T | string =>
    typeof value === "string" && value.length > 160 ? `${value.slice(0, 160)}…` : value;
  for (const [index, fixture] of input.fixtures.slice(0, 30).entries()) {
    const coordinator = must(input.coordinatorOf.get(fixture.taskId), "chat coordinator");
    const sent = input.chatSendInputs.get(index);
    if (sent?.length === 1 && sent[0] === coordinator) continue;
    const agentId = Number(coordinator);
    const rows = await input.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, agentId));
    const [agent] = await input.db.select().from(agents).where(eq(agents.id, agentId));
    const timeline = Object.fromEntries(
      Object.entries(input.chatTimeline.get(index) ?? {}).map(([milestone, at]) => [
        milestone,
        Math.round(at - input.started),
      ]),
    );
    console.error(
      "RUNTIME_LOAD_MISSING_CHAT",
      JSON.stringify(
        {
          index,
          coordinator,
          sent: sent ?? [],
          timelineMs: timeline,
          lane: drainLanes.drainLaneStateForTests(agentId),
          publicationGateTimeouts: publicationGateTimeouts(),
          pendingRows: rows,
          agent,
        },
        truncate,
      ),
    );
  }
}

function loadSignal(
  execution: {
    agentId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
    turnEpoch: number;
  },
  kind: number,
  streamEpoch: string,
  nextSequence: () => number,
): RuntimeSignal {
  const owner = {
    agentId: execution.agentId,
    executionGeneration: execution.executionGeneration,
    spawnIncarnationId: execution.spawnIncarnationId,
    turnEpoch: execution.turnEpoch,
  };
  if (kind < 2)
    return {
      type: "AgentStateChanged",
      ...owner,
      streamEpoch,
      stateSequence: nextSequence(),
      state: { newState: kind === 0 ? "working" : "idle" },
    };
  if (kind === 2)
    return {
      type: "InputSent",
      ...owner,
      text: "load input",
      timestamp: new Date().toISOString(),
    };
  if (kind === 3)
    return {
      type: "ExternalMcpCall",
      agentId: owner.agentId,
      executionGeneration: owner.executionGeneration,
      spawnIncarnationId: owner.spawnIncarnationId,
      alias: "test",
      integrationId: "test-integration",
      invocationId: crypto.randomUUID(),
      method: "tools/call",
      tool: "test",
      status: "ok",
      httpStatus: 200,
      latencyMs: 10,
    };
  return {
    uncommittedOnly: true as const,
    type: "WorktreeChanged",
    agentId: owner.agentId,
    executionGeneration: owner.executionGeneration,
    spawnIncarnationId: owner.spawnIncarnationId,
    streamEpoch,
    stateSequence: nextSequence(),
    dirty: true,
    changedFiles: [{ path: "src/load.ts", kind: "modified", additions: 1, deletions: 0 }],
  };
}

/* eslint-disable @typescript-eslint/no-restricted-types -- transparent pg overload and scheduler-state inspection in opt-in diagnostics. */
function installLoadDiagnostics(pool: Pool, env: PostgresTestEnv) {
  interface Sample {
    type: string;
    wallMs: number;
    laneMs: number;
    queries: number;
    transactionMs: number;
    began?: number;
  }
  const context = new AsyncLocalStorage<Sample>();
  const laneContext = new AsyncLocalStorage<{ sample?: Sample }>();
  const samples: Sample[] = [],
    checkoutMs: number[] = [];
  const schedulers = new Set<RuntimeSignalLanes>();
  const waits = new Map<string, number>();
  /** Lock-wait samples by the waiter's normalized statement, with its blockers' statements. */
  const lockWaits = new Map<
    string,
    { target: string; samples: number; blockers: Map<string, number> }
  >();
  let enabled = false;
  let sampling = false;
  let sampler: ReturnType<typeof setInterval> | undefined;
  const observer = env.pool(1);
  const onSignal = runtimeWebSocketDeps.onSignal;
  const handlerSpy = vi
    .spyOn(runtimeWebSocketDeps, "onSignal")
    .mockImplementation(async (signal, ctx) => {
      if (!enabled || signal.type === "Handshake" || signal.type === "ActiveAgents")
        return onSignal(signal, ctx);
      const sample: Sample = {
        type: signal.type,
        wallMs: 0,
        laneMs: 0,
        queries: 0,
        transactionMs: 0,
      };
      const lane = laneContext.getStore();
      if (lane) lane.sample = sample;
      const start = performance.now();
      samples.push(sample);
      return context.run(sample, async () => {
        try {
          return await onSignal(signal, ctx);
        } finally {
          sample.wallMs = performance.now() - start;
        }
      });
    });
  // oxlint-disable-next-line typescript/unbound-method -- call below preserves the scheduler receiver.
  const schedule: RuntimeSignalLanes["schedule"] = Reflect.get(
    RuntimeSignalLanes.prototype,
    "schedule",
  );
  const laneSpy = vi.spyOn(RuntimeSignalLanes.prototype, "schedule").mockImplementation(function (
    this: RuntimeSignalLanes,
    ...args
  ) {
    schedulers.add(this);
    const [key, run] = args;
    return schedule.call(this, key, async () => {
      const lane: { sample?: Sample } = {},
        start = performance.now();
      try {
        await laneContext.run(lane, run);
      } finally {
        if (lane.sample) lane.sample.laneMs = performance.now() - start;
      }
    });
  });
  pool.on("connect", (client) => {
    client.query = new Proxy(client.query.bind(client), {
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- pg query overload forwarding.
      apply(target, receiver, args: unknown[]) {
        const sample = context.getStore();
        if (!sample || !enabled) return Reflect.apply(target, receiver, args) as object | undefined;
        sample.queries++;
        const input = args[0];
        const text =
          typeof input === "string"
            ? input
            : input && typeof input === "object" && "text" in input
              ? String(input.text)
              : "";
        if (/^begin\b/i.test(text)) sample.began = performance.now();
        const finish = () => {
          if (/^(commit|rollback)\b/i.test(text) && sample.began !== undefined) {
            sample.transactionMs += performance.now() - sample.began;
            sample.began = undefined;
          }
        };
        const callback = args.at(-1);
        if (typeof callback === "function") {
          args[args.length - 1] = (...values: unknown[]) => {
            finish();
            return Reflect.apply(callback, receiver, values) as unknown;
          };
          return Reflect.apply(target, receiver, args) as object | undefined;
        }
        return Promise.resolve(Reflect.apply(target, receiver, args) as Promise<unknown>).finally(
          finish,
        );
      },
    });
  });
  const connect = pool.connect.bind(pool);
  pool.connect = new Proxy(connect, {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- pg connect callback/promise overload forwarding.
    apply(target, receiver, args: unknown[]) {
      const start = performance.now();
      const finish = () => {
        if (enabled) checkoutMs.push(performance.now() - start);
      };
      const callback = args.at(-1);
      if (typeof callback === "function") {
        args[args.length - 1] = (...values: unknown[]) => {
          finish();
          return Reflect.apply(callback, receiver, values) as unknown;
        };
        return Reflect.apply(target, receiver, args) as object | undefined;
      }
      return Promise.resolve(Reflect.apply(target, receiver, args) as Promise<unknown>).then(
        (client) => {
          finish();
          return client;
        },
      );
    },
  });
  const sampleLocks = async () => {
    if (sampling) return;
    sampling = true;
    try {
      const result = await observer.query<{
        wait_event_type: string;
        wait_event: string;
        target: string;
        blockers: number[];
        statement: string;
        blocker_statements: string[] | null;
      }>(`
        SELECT a.pid, a.wait_event_type, a.wait_event, pg_blocking_pids(a.pid) AS blockers,
          left(regexp_replace(a.query, '\\s+', ' ', 'g'), 200) AS statement,
          (SELECT array_agg(left(regexp_replace(b.query, '\\s+', ' ', 'g'), 160))
             FROM pg_stat_activity b WHERE b.pid = ANY(pg_blocking_pids(a.pid))) AS blocker_statements,
          COALESCE(c.relname, substring(a.query from '(runtime_signal_receipt_retention|runtime_authority_gates|project_task_card_counters|task_states|agents|[a-z_]*due_work[a-z_]*)'), l.locktype) AS target
        FROM pg_stat_activity a LEFT JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
        LEFT JOIN pg_class c ON c.oid=l.relation
        WHERE a.datname=current_database() AND a.pid<>pg_backend_pid() AND a.state='active' AND a.wait_event IS NOT NULL
      `);
      for (const row of result.rows) {
        const key = JSON.stringify({
          wait_event_type: row.wait_event_type,
          wait_event: row.wait_event,
          target: row.target,
          blockers: row.blockers,
        });
        waits.set(key, (waits.get(key) ?? 0) + 1);
        if (row.wait_event_type !== "Lock") continue;
        const statement = normalizeSql(row.statement);
        const entry = lockWaits.get(statement) ?? {
          target: row.target,
          samples: 0,
          blockers: new Map<string, number>(),
        };
        entry.samples++;
        for (const blocker of row.blocker_statements ?? []) {
          const text = normalizeSql(blocker);
          entry.blockers.set(text, (entry.blockers.get(text) ?? 0) + 1);
        }
        lockWaits.set(statement, entry);
      }
    } finally {
      sampling = false;
    }
  };
  return {
    start() {
      enabled = true;
      sampler = setInterval(() => {
        void sampleLocks();
      }, 100);
    },
    lanes() {
      let active = 0;
      const queued: Record<string, number> = {};
      for (const scheduler of schedulers) {
        const running = Reflect.get(scheduler, "running") as Set<string>;
        const queue = Reflect.get(scheduler, "queue") as { key?: string }[];
        active += running.size;
        for (const item of queue)
          queued[item.key ?? "unresolved"] = (queued[item.key ?? "unresolved"] ?? 0) + 1;
      }
      return { activeLanes: active, queuedPerLane: queued };
    },
    async summary() {
      if (sampler) clearInterval(sampler);
      await sampleLocks();
      const types: Record<
        string,
        {
          count: number;
          handlerMs: ReturnType<typeof distribution>;
          laneMs: ReturnType<typeof distribution>;
          queryCount: ReturnType<typeof distribution>;
          transactionMs: ReturnType<typeof distribution>;
        }
      > = {};
      for (const type of new Set(samples.map((sample) => sample.type))) {
        const selected = samples.filter((sample) => sample.type === type);
        types[type] = {
          count: selected.length,
          handlerMs: distribution(selected.map((s) => s.wallMs)),
          laneMs: distribution(selected.map((s) => s.laneMs)),
          queryCount: distribution(selected.map((s) => s.queries)),
          transactionMs: distribution(selected.map((s) => s.transactionMs)),
        };
      }
      return {
        types,
        poolCheckoutMs: distribution(checkoutMs),
        waits: [...waits].map(([key, count]) => ({
          ...(JSON.parse(key) as object),
          samples: count,
        })),
        topLockWaits: [...lockWaits]
          .sort((a, b) => b[1].samples - a[1].samples)
          .slice(0, 10)
          .map(([statement, entry]) => ({
            statement,
            target: entry.target,
            samples: entry.samples,
            blockers: [...entry.blockers]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([text, count]) => ({ statement: text, samples: count })),
          })),
      };
    },
    stop() {
      enabled = false;
      if (sampler) clearInterval(sampler);
      handlerSpy.mockRestore();
      laneSpy.mockRestore();
      pool.connect = connect;
    },
  };
}

interface LanePeerOptions {
  capabilities?: string[];
  /** Supplies a command's result; a pending promise holds the reply. */
  reply?: (command: RuntimeCommandBody) => Promise<object | undefined> | object | undefined;
}

/** Record one peer's signal ACKs in arrival order and answer its commands. */
function answerLanePeer(
  ws: WebSocket,
  peer: { acks: Set<string>; ackLog: string[]; commands: RuntimeCommandBody[] },
  reply?: LanePeerOptions["reply"],
) {
  ws.on("message", (raw) => {
    const frame = JSON.parse(
      Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8"),
    ) as { kind?: string; commandId?: string };
    const ack = signalAckSchema.safeParse(frame);
    if (ack.success) {
      peer.acks.add(ack.data.signalId);
      peer.ackLog.push(ack.data.signalId);
    }
    const command = controlPlaneToRuntimeMessageSchema.safeParse(frame);
    if (command.success) peer.commands.push(command.data.command);
    if (frame.kind !== "command" || !frame.commandId) return;
    const answer = (result?: object) => {
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: frame.commandId,
          accepted: true,
          ...(result ? { result } : {}),
        }),
      );
    };
    const result = command.success ? reply?.(command.data.command) : undefined;
    if (result instanceof Promise) void result.then(answer);
    else answer(result);
  });
}

async function socketLaneRig(
  env: PostgresTestEnv,
  options: LanePeerOptions & {
    holdSnapshot?: ReturnType<typeof makeGate>;
    nonLiveThird?: boolean;
    admission?: RuntimeWsTestServerOptions["admission"];
    /** Runs at handler entry, before the production handler. */
    onHandlerEntry?: (signal: RuntimeSignal) => Promise<void>;
  } = {},
) {
  const { pool, onClose } = socketCase(env);
  const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
  const gates = new Map<
    string,
    { gate: ReturnType<typeof makeGate>; phase: "receipt" | "commit" | "capacity" }
  >();
  pool.on("connect", (client) => {
    let commitGate: ReturnType<typeof makeGate> | undefined;
    let capacityGate: ReturnType<typeof makeGate> | undefined;
    client.query = new Proxy(client.query.bind(client), {
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- transparent pg overload forwarding.
      apply(target, receiver, args: unknown[]) {
        const input = args[0];
        const text =
          typeof input === "string"
            ? input
            : input && typeof input === "object" && "text" in input
              ? String(input.text)
              : "";
        const values = Array.isArray(args[1])
          ? args[1]
          : input && typeof input === "object" && "values" in input && Array.isArray(input.values)
            ? input.values
            : [];
        let hold: ReturnType<typeof makeGate> | undefined;
        if (/insert into "runtime_signal_receipts"/i.test(text)) {
          for (const [id, entry] of gates)
            if (values.includes(id)) {
              if (entry.phase === "receipt") hold = entry.gate;
              else if (entry.phase === "commit") commitGate = entry.gate;
              else capacityGate = entry.gate;
            }
        }
        if (/^commit\b/i.test(text) && commitGate) {
          hold = commitGate;
          commitGate = undefined;
        }
        if (capacityGate && /from "runtimes"/i.test(text) && /for no key update/i.test(text)) {
          const gate = capacityGate;
          capacityGate = undefined;
          return Promise.resolve(Reflect.apply(target, receiver, args) as Promise<unknown>).then(
            async (value) => {
              gate.arrive();
              await gate.released;
              return value;
            },
          );
        }
        if (!hold) return Reflect.apply(target, receiver, args) as object | undefined;
        hold.arrive();
        return hold.released.then(() => Reflect.apply(target, receiver, args) as Promise<unknown>);
      },
    });
  });
  setTestDb(db);
  resetRuntimeConnectionsForTests();
  const first = await scaffoldTask(db, { withoutLifecycle: true });
  const fixtures = [first];
  for (let index = 1; index < 3; index++)
    fixtures.push(
      await scaffoldTask(db, {
        accountId: first.accountId,
        userId: first.userId,
        withWorker: false,
        withoutLifecycle: true,
        coordinatorState: options.nonLiveThird && index === 2 ? "unknown" : "working",
      }),
    );
  const runtime = await createTestRuntime(db, { accountId: first.accountId });
  const owners = fixtures
    .flatMap((f) => [f.coordinator, ...(f.worker ? [f.worker] : [])])
    .map((a) => ({
      agentId: String(a.id),
      executionGeneration: 1,
      spawnIncarnationId: crypto.randomUUID(),
      turnEpoch: 4,
    }));
  await db
    .update(tasks)
    .set({ runtimeId: runtime.runtimeId })
    .where(
      inArray(
        tasks.id,
        fixtures.map((f) => f.taskId),
      ),
    );
  for (const owner of owners) {
    await db
      .update(agents)
      .set({
        runtimeId: runtime.runtimeId,
        executionGeneration: 1,
        turnIncarnationId: owner.spawnIncarnationId,
        turnEpoch: 4,
        pid: options.nonLiveThird && owner === owners[3] ? null : 1234,
      })
      .where(eq(agents.id, Number(owner.agentId)));
    await seedAgentLifecycleProjection(db, Number(owner.agentId));
  }
  await db
    .update(runtimes)
    .set({ lastUsageProbeAt: new Date() })
    .where(eq(runtimes.id, runtime.runtimeId));
  const connectionId = crypto.randomUUID(),
    streamEpoch = crypto.randomUUID();
  const acks = new Set<string>(),
    seen = new Set<string>(),
    finished = new Set<string>();
  const commands: RuntimeCommandBody[] = [],
    ackLog: string[] = [];
  const outcomes: { type: RuntimeSignal["type"]; outcome: unknown }[] = [];
  let initialized = false,
    pings = 0;
  const server = await startRuntimeWsTestServer({
    admission: options.admission,
    wrapSignal: async (signal, run) => {
      const outcome = await run();
      outcomes.push({ type: signal.type, outcome });
      return outcome;
    },
    afterPing: () => {
      pings++;
    },
    observeSignal: async (signal, ctx) => {
      seen.add(ctx.signalId);
      if (initialized && signal.type === "ActiveAgents" && options.holdSnapshot) {
        options.holdSnapshot.arrive();
        await options.holdSnapshot.released;
      }
      await options.onHandlerEntry?.(signal);
    },
    afterSignal: (_signal, ctx) => {
      finished.add(ctx.signalId);
    },
  });
  const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    for (const { gate } of gates.values()) gate.release();
    options.holdSnapshot?.release();
    ws.terminate();
    closing = server.close();
    return closing;
  }
  onClose(close);
  const closed = vi.fn();
  ws.on("close", closed);
  answerLanePeer(ws, { acks, ackLog, commands }, options.reply);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const send = (signal: Parameters<typeof signalEnvelope>[0], id = crypto.randomUUID()) => {
    ws.send(JSON.stringify(signalEnvelope(signal, id)));
    return id;
  };
  send({
    type: "Handshake",
    store: { encrypted: false, tokenKid: null },
    ...runtime,
    connectionId,
    instanceId: TEST_RUNTIME_INSTANCE_ID,
    version: "test",
    capabilities: options.capabilities ?? [],
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "opus" },
          { efforts: [], id: "sonnet" },
        ],
      },
    ],
  });
  await ws.waitForAdmission();
  const snapshot = (highWater: number) =>
    activeAgentsSignal(
      owners.map((o) => ({
        ...o,
        ...(options.nonLiveThird && o === owners[3] ? {} : { pid: 1234 }),
        state: options.nonLiveThird && o === owners[3] ? "unknown" : "working",
      })),
      connectionId,
      { streamEpoch, stateSequenceHighWater: highWater },
    );
  const snapshotId = send(snapshot(10));
  await waitFor(() => finished.has(snapshotId), { timeout: 10_000 });
  await server.settle();
  initialized = true;
  const state = (
    ownerIndex: number,
    sequence: number,
    newState: "working" | "idle" = "working",
  ): RuntimeSignal => ({
    type: "AgentStateChanged",
    ...must(owners[ownerIndex], "lane owner"),
    streamEpoch,
    stateSequence: sequence,
    state: {
      newState,
      ...(newState === "working"
        ? { activity: { type: "tool_call", detail: `sequence ${String(sequence)}` } }
        : {}),
    },
  });
  const hold = (id: string, phase: "receipt" | "commit" | "capacity" = "receipt") => {
    const gate = makeGate();
    gates.set(id, { gate, phase });
    return gate;
  };
  const cursor = async () =>
    Number(
      must(
        (
          await env.readCommitted<{ seq: string }>(
            "SELECT sequence AS seq FROM runtime_state_stream_cursors WHERE runtime_id=$1",
            [runtime.runtimeId],
          )
        )[0],
        "runtime cursor",
      ).seq,
    );
  const ack = (id: string) =>
    waitFor(() => acks.has(id), { timeout: 10_000, message: `missing ACK ${id}` });
  return {
    db,
    pool,
    ws,
    closed,
    commands,
    server,
    owners,
    fixtures,
    runtime,
    connectionId,
    streamEpoch,
    send,
    state,
    snapshot,
    hold,
    cursor,
    ack,
    acks,
    ackLog,
    outcomes,
    seen,
    finished,
    pingCount: () => pings,
    close,
  };
}

async function reconnectLaneRig(
  rig: Awaited<ReturnType<typeof socketLaneRig>>,
  highWater: number,
  options: LanePeerOptions = {},
) {
  const connectionId = crypto.randomUUID();
  const ws = new WebSocket(`ws://127.0.0.1:${String(rig.server.port)}/ws/runtime`),
    acks = new Set<string>(),
    ackLog: string[] = [],
    commands: RuntimeCommandBody[] = [];
  answerLanePeer(ws, { acks, ackLog, commands }, options.reply);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const send = (signal: Parameters<typeof signalEnvelope>[0], id = crypto.randomUUID()) => {
    ws.send(JSON.stringify(signalEnvelope(signal, id)));
    return id;
  };
  send({
    type: "Handshake",
    store: { encrypted: false, tokenKid: null },
    ...rig.runtime,
    connectionId,
    instanceId: TEST_RUNTIME_INSTANCE_ID,
    version: "test",
    capabilities: options.capabilities ?? [],
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "opus" },
          { efforts: [], id: "sonnet" },
        ],
      },
    ],
  });
  await ws.waitForAdmission();
  send(
    activeAgentsSignal(
      rig.owners.map((owner) => ({ ...owner, pid: 1234, state: "working" })),
      connectionId,
      { streamEpoch: rig.streamEpoch, stateSequenceHighWater: highWater },
    ),
  );
  await rig.server.settle();
  return { ws, acks, ackLog, commands, send };
}

/* eslint-enable @typescript-eslint/no-restricted-types */

const PUSH_HEAD = "a".repeat(40);

/** The forge and runtime side of one push whose branch has no pull request yet. */
function answerPushCommand(command: RuntimeCommandBody, branch: string, number: number) {
  if (command.type === "GitPush") return { started: true, pushId: command.pushId };
  if (command.type !== "ProviderOp") return undefined;
  const { forgeRepoId, repoUrl } = DEFAULT_FIXTURE_REPOSITORY;
  const request = {
    id: String(number),
    number,
    webUrl: `${repoUrl}/pull/${String(number)}`,
    headSha: PUSH_HEAD,
    sourceRepositoryId: forgeRepoId,
    targetRepositoryId: forgeRepoId,
  };
  switch (command.op.type) {
    case "findPullRequests":
      return { ok: true, value: [] };
    case "createPullRequest":
      return { ok: true, value: request };
    case "getPullRequest":
      return {
        ok: true,
        value: {
          ...request,
          state: "open",
          mergeable: null,
          targetBranch: "main",
          headBranch: branch,
          mergeCommitSha: null,
          mergedAt: null,
        },
      };
    default:
      throw new Error(`Unexpected provider op: ${command.op.type}`);
  }
}

/**
 * A started push whose parked owner is due only after a receipt re-arms it. Its
 * retry gate has elapsed, so the report's postcommit run claims the owner.
 * `publication` holds every provider reply once the report is sent.
 */
async function pushLaneRig(
  env: PostgresTestEnv,
  options: Pick<
    NonNullable<Parameters<typeof socketLaneRig>[1]>,
    "admission" | "onHandlerEntry"
  > = {},
) {
  const publication = makeGate();
  // Cases share one database and repository, so each owns its branch and request number.
  const branch = `push-${crypto.randomUUID()}`,
    worktreePath = "/worktrees/push";
  let reported = false,
    requestNumber = 0;
  const answer = (command: RuntimeCommandBody) => answerPushCommand(command, branch, requestNumber);
  const capabilities = ["pinned_push_v1", PINNED_PUBLICATION_CAPABILITY];
  const rig = await socketLaneRig(env, {
    ...options,
    capabilities,
    reply: (command) => {
      const result = answer(command);
      if (!reported || command.type !== "ProviderOp") return result;
      publication.arrive();
      return publication.released.then(() => result);
    },
  });
  const f = must(rig.fixtures[1], "push task");
  requestNumber = f.coordinator.id;
  await seedVerifiedGitCoordinator(rig.db, f);
  await rig.db
    .update(agents)
    .set({ worktreePath, branchName: branch })
    .where(eq(agents.id, f.coordinator.id));
  await rig.db.update(tasks).set({ dirty: true }).where(eq(tasks.id, f.taskId));
  expect(await pushCoordinatorIfDirty(rig.db, f.taskId)).toEqual({ started: true });
  const push = must(
    (await rig.db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, f.taskId)))[0],
    "push row",
  );
  expect(push).toMatchObject({ state: "running", error: null });
  const ownerId = must(push.ownerEffectId, "push owner");
  const [parked] = await rig.db
    .update(taskEffects)
    .set({
      retryNotBefore: sql`statement_timestamp() - interval '1 second'`,
      availableAt: sql`statement_timestamp() + interval '1 day'`,
    })
    .where(and(eq(taskEffects.id, ownerId), eq(taskEffects.state, "pending")))
    .returning({ id: taskEffects.id });
  must(parked, "parked owner");
  const report: RuntimeSignal = {
    type: "GitPushFinished",
    pushId: push.id,
    branch,
    headSha: PUSH_HEAD,
  };
  return {
    ...rig,
    // A replacement session's snapshot must report the checkout the push was frozen on.
    owners: rig.owners.map((owner) =>
      owner.agentId === String(f.coordinator.id) ? { ...owner, worktreePath } : owner,
    ),
    publication,
    pushId: push.id,
    branch,
    ownerId,
    capabilities,
    answer,
    report,
    sendReport: (id: string) => {
      reported = true;
      rig.send(report, id);
    },
    reportOutcomes: () =>
      rig.outcomes.filter(({ type }) => type === "GitPushFinished").map(({ outcome }) => outcome),
    /** Read from a separate session, so it sees committed state only. */
    committed: async (signalId: string) =>
      must(
        (
          await env.readCommitted<{
            receipts: string[] | null;
            push: string;
            owner: string;
            branches: number;
            requests: number;
          }>(
            `SELECT (SELECT array_agg(result::text) FROM runtime_signal_receipts WHERE signal_id=$1) AS receipts,
              (SELECT state::text FROM git_push_requests WHERE id=$2) AS push,
              (SELECT state::text FROM task_effects WHERE id=$3) AS owner,
              (SELECT count(*)::int FROM artifacts WHERE task_id=$4 AND type='branch-pushed') AS branches,
              (SELECT count(*)::int FROM artifacts WHERE task_id=$4 AND type='pr') AS requests`,
            [signalId, push.id, ownerId, f.taskId],
          )
        )[0],
        "committed push state",
      ),
    close: () => {
      publication.release();
      return rig.close();
    },
  };
}

const PUBLISHED = {
  receipts: ["completed"],
  push: "succeeded",
  owner: "succeeded",
  branches: 1,
  requests: 1,
};

function createdPullRequests(commands: readonly RuntimeCommandBody[]) {
  return commands.filter(
    (command) => command.type === "ProviderOp" && command.op.type === "createPullRequest",
  ).length;
}

describePostgres("runtime socket task-lane commit order", () => {
  let env: PostgresTestEnv;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "runtime-socket-lanes", schema: { kind: "app" } });
  }, 120_000);
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  const receiptInsert = /^insert into "runtime_signal_receipts"/i;
  const taskLock = /from "tasks"[\s\S]*for no key update/i;
  function attempts(queries: readonly ObservedPostgresQuery[], signalId: string) {
    return queries.filter(
      (query) => receiptInsert.test(query.sql) && query.parameters?.includes(signalId),
    );
  }
  const receiptRows = (signalId: string) =>
    env.readCommitted<{ result: string }>(
      "SELECT result FROM runtime_signal_receipts WHERE signal_id = $1",
      [signalId],
    );

  it("commits dream shutdown before quiescence locks the foreign validation owner", async () => {
    const rig = await socketLaneRig(env);
    const keeper = await env.session("dream shutdown trigger keeper");
    const peer = await env.session("validator owner then dreaming task");
    let gate: Awaited<ReturnType<typeof installTriggerGate>> | undefined;
    let peerWork: Promise<void> | undefined;
    const trace = instrumentPostgresPool(rig.pool, {
      captureParameters: (statement) => receiptInsert.test(statement) || taskLock.test(statement),
    });
    try {
      const child = must(rig.fixtures[0], "dreaming task");
      const worker = must(child.worker, "dreaming worker");
      const goal = await scaffoldTask(rig.db, {
        accountId: child.accountId,
        userId: child.userId,
        withWorker: false,
        taskNumber: child.taskNumber + 1,
      });
      await seedVerifiedGitCoordinator(rig.db, goal);
      await updateTaskPolicy(rig.db, goal.taskId, { kind: "goal" });
      await updateTaskPolicy(rig.db, child.taskId, {
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      const validator = must(
        (await createValidatorTopology(rig.db, goal, { count: 1 })).validators[0],
        "goal validator",
      );
      const submitted = await seedSubmittedResultV2(rig.db, child.taskId);
      await openRound(rig.db, {
        target: {
          kind: "result",
          taskId: child.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
        },
        requester: {
          kind: "goalie",
          validatorOwnerTaskId: goal.taskId,
          requesterTaskId: goal.taskId,
          requestedByAgentId: goal.coordinator.id,
        },
        passes: [
          {
            roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
            assignment: "Review the child attempt",
          },
        ],
      });
      await rig.server.settle();
      const requestedAt = new Date();
      await rig.db
        .update(agents)
        .set({ dreamingRequestedAt: requestedAt, shutdownRequestedAt: requestedAt })
        .where(eq(agents.id, worker.id));
      gate = await installTriggerGate(
        keeper,
        "agents",
        "UPDATE",
        `OLD.id = ${String(worker.id)} AND OLD.dreaming_requested_at IS NOT NULL AND NEW.dreaming_requested_at IS NULL`,
        "AFTER",
      );
      await gate.close();
      trace.start();
      const signalId = rig.send(rig.state(1, 11, "idle"));
      await waitFor(
        async () => {
          const pid = attempts(trace.queries, signalId)[0]?.backendPid;
          if (pid === undefined) return false;
          const [row] = await env.readCommitted<{ blocked: boolean }>(
            "SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked",
            [keeper.pid, pid],
          );
          return row?.blocked === true;
        },
        { message: "dream shutdown did not park inside its projection" },
      );
      const receiptPid = must(attempts(trace.queries, signalId)[0]?.backendPid, "receipt pid");
      expect(await receiptRows(signalId)).toEqual([]);

      await peer.query("BEGIN");
      // Let the receipt's backend detect a lock cycle, if any.
      await peer.query("SET LOCAL deadlock_timeout = '10s'");
      await peer.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [goal.taskId]);
      const takingChild = peer.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [
        child.taskId,
      ]);
      peerWork = Promise.allSettled([takingChild]).then(() => undefined);
      expect(await env.waitUntilBlocked(peer, { operation: takingChild })).toContain(receiptPid);

      await gate.open();
      await takingChild;
      await peer.query("COMMIT");
      await rig.server.settle();
      expect(trace.queries.flatMap((query) => query.errorCode ?? [])).not.toContain("40P01");
      expect(trace.queries.flatMap((query) => query.errorCode ?? [])).not.toContain("25P02");
      const receipts = attempts(trace.queries, signalId);
      expect(receipts).toHaveLength(1);
      const attempt = must(receipts[0], "receipt attempt");
      const commit = must(
        trace.queries.find(
          (query) => query.kind === "commit" && query.transaction === attempt.transaction,
        ),
        "receipt commit",
      );
      const locks = trace.queries.filter(
        (query) =>
          taskLock.test(query.sql) &&
          query.parameters?.some(
            (param) =>
              param === goal.taskId || (Array.isArray(param) && param.includes(goal.taskId)),
          ),
      );
      expect(locks.length).toBeGreaterThan(0);
      for (const lock of locks) {
        expect(lock.transaction).not.toBe(attempt.transaction);
        expect(lock.issuedAt).toBeGreaterThanOrEqual(must(commit.completedAt, "commit completed"));
      }
      expect(await receiptRows(signalId)).toEqual([{ result: "completed" }]);
      expect(
        await env.readCommitted(
          `SELECT state, dreaming_requested_at, last_dream_completed_at IS NOT NULL AS dreamed
           FROM agents WHERE id = $1`,
          [worker.id],
        ),
      ).toEqual([{ state: "idle", dreaming_requested_at: null, dreamed: true }]);
      expect(rig.acks.has(signalId)).toBe(true);
      expect(rig.ws.readyState).toBe(WebSocket.OPEN);
      expect(rig.closed).not.toHaveBeenCalled();
      expect(rig.commands).toContainEqual(
        expect.objectContaining({ type: "StopAgent", agentId: String(worker.id) }),
      );
    } finally {
      await gate?.open();
      await peerWork;
      await peer.query("ROLLBACK");
      await rig.close();
      trace.restore();
      await gate?.drop();
      await peer.end();
      await keeper.end();
    }
  }, 30_000);

  it.each([
    { code: "22012", expectedAttempts: 1, delivered: false },
    { code: "40P01", expectedAttempts: 2, delivered: true },
  ] as const)(
    "isolates worker error delivery SQLSTATE $code from the ordered receipt",
    async ({ code, expectedAttempts, delivered }) => {
      const rig = await socketLaneRig(env);
      const trace = instrumentPostgresPool(rig.pool, {
        captureParameters: (statement) => receiptInsert.test(statement),
      });
      const realRead = inputReadiness.readTaskInputExecutionBlocked;
      let injected = 0;
      const seam = vi.spyOn(inputReadiness, "readTaskInputExecutionBlocked");
      try {
        const f = must(rig.fixtures[0], "worker error task");
        const worker = must(f.worker, "errored worker");
        seam.mockImplementation(async (writer, input) => {
          if (input.taskId === f.taskId && input.agentId === f.coordinator.id && injected === 0) {
            injected += 1;
            await writer.execute(
              code === "22012"
                ? sql`select 1/0`
                : sql`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40P01'; END $$`,
            );
          }
          return realRead(writer, input);
        });
        trace.start();
        const signalId = rig.send({
          ...rig.state(1, 11),
          type: "AgentStateChanged",
          state: { newState: "errored", errorType: "auth_failure" },
        });
        await rig.server.settle();
        expect(injected).toBe(1);
        const inserts = attempts(trace.queries, signalId);
        expect(inserts).toHaveLength(expectedAttempts);
        const first = must(inserts[0], "first receipt attempt");
        const poisonedAt = trace.queries.findIndex(
          (query) => query.errorCode === code && query.transaction === first.transaction,
        );
        expect(poisonedAt).toBeGreaterThanOrEqual(0);
        expect(
          trace.queries
            .slice(poisonedAt + 1)
            .find((query) => query.transaction === first.transaction)?.sql,
        ).toMatch(/^rollback to savepoint /i);
        expect(trace.queries.some((query) => query.errorCode === "25P02")).toBe(false);
        expect(await receiptRows(signalId)).toEqual([{ result: "completed" }]);
        expect(rig.acks.has(signalId)).toBe(true);
        expect(rig.ws.readyState).toBe(WebSocket.OPEN);
        expect(rig.closed).not.toHaveBeenCalled();
        expect(
          await env.readCommitted(
            "SELECT state, (error_coordinator_notified_at IS NOT NULL) AS notified FROM agents WHERE id = $1",
            [worker.id],
          ),
        ).toEqual([{ state: "errored", notified: delivered }]);
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE target_agent_id = $1 AND kind = 'worker_errored'",
            [f.coordinator.id],
          ),
        ).toHaveLength(delivered ? 1 : 0);
      } finally {
        await rig.close();
        seam.mockRestore();
        trace.restore();
      }
    },
  );

  it.each(["bad digest", "regressing high-water"] as const)(
    "advances the committed cursor after a rejected ActiveAgents snapshot: %s",
    async (rejection) => {
      const rig = await socketLaneRig(env);
      try {
        const rejected = rig.snapshot(rejection === "bad digest" ? 100 : 9);
        if (rejection === "bad digest") rejected.snapshotDigest = "0".repeat(64);
        rig.send(rejected);
        await rig.server.settle();
        expect(await rig.cursor()).toBe(10);
        expect(rig.ws.readyState).toBe(WebSocket.OPEN);
        for (const sequence of [11, 12]) {
          const id = rig.send(rig.state(0, sequence));
          await rig.ack(id);
          await rig.server.settle();
          expect(await rig.cursor()).toBe(sequence);
          const receipts = await env.readCommitted<{ result: string }>(
            "SELECT result FROM runtime_signal_receipts WHERE runtime_id=$1 AND signal_id=$2",
            [rig.runtime.runtimeId, id],
          );
          expect(receipts).toEqual([{ result: "completed" }]);
        }
      } finally {
        await rig.close();
      }
    },
  );

  it("applies a task's lower fact after another task's higher one committed, superseding only at the snapshot floor", async () => {
    const rig = await socketLaneRig(env);
    try {
      const agentState = async (ownerIndex: number) =>
        env.readCommitted<{ sequence: string | null }>(
          "SELECT runtime_stream_sequence AS sequence FROM agents WHERE id = $1",
          [Number(must(rig.owners[ownerIndex], "lane owner").agentId)],
        );
      const obsolete = async (signalId: string) =>
        env.readCommitted<{ reason: string | null }>(
          "SELECT payload->>'streamObsoleteReason' AS reason FROM events WHERE dedupe_key = $1",
          [`runtime-signal:${signalId}:agent`],
        );
      // Task two's frame at 12 overtakes task one's frame at 11.
      const higher = rig.send(rig.state(2, 12));
      await rig.ack(higher);
      await rig.server.settle();
      expect(await rig.cursor()).toBe(12);
      expect(await agentState(2)).toEqual([{ sequence: "12" }]);
      const lower = rig.send(rig.state(0, 11, "idle"));
      await rig.ack(lower);
      await rig.server.settle();
      expect(await obsolete(lower)).toEqual([{ reason: null }]);
      expect(await agentState(0)).toEqual([{ sequence: "11" }]);
      expect(
        await env.readCommitted("SELECT state FROM agents WHERE id = $1", [
          Number(must(rig.owners[0], "lane owner").agentId),
        ]),
      ).toEqual([{ state: "idle" }]);
      expect(await rig.cursor()).toBe(12);
      // At or below the snapshot high-water (10) the snapshot already holds it.
      const covered = rig.send(rig.state(3, 10, "idle"));
      await rig.ack(covered);
      await rig.server.settle();
      expect(await obsolete(covered)).toEqual([{ reason: "sequence_superseded" }]);
    } finally {
      await rig.close();
    }
  });

  it("commits task two before a held lower sequence and advances only the committed prefix", async () => {
    const rig = await socketLaneRig(env);
    const id = crypto.randomUUID(),
      gate = rig.hold(id);
    try {
      rig.send(rig.state(0, 11), id);
      await gate.reached;
      const later = rig.send(rig.state(2, 12));
      await rig.ack(later);
      expect(await rig.cursor()).toBe(10);
      expect(rig.acks.has(id)).toBe(false);
      gate.release();
      await rig.ack(id);
      await rig.server.settle();
      expect(await rig.cursor()).toBe(12);
      const rows = await env.readCommitted<{ signal_id: string }>(
        "SELECT signal_id FROM runtime_signal_receipts WHERE runtime_id=$1 AND result='completed'",
        [rig.runtime.runtimeId],
      );
      expect(rows.map((row) => row.signal_id)).toEqual(expect.arrayContaining([id, later]));
    } finally {
      await rig.close();
    }
  });

  it("commits cursor eleven and ACKs thirteen while twelve is held before shared writes", async () => {
    const rig = await socketLaneRig(env);
    const id = crypto.randomUUID(),
      gate = rig.hold(id);
    try {
      const first = rig.send(rig.state(0, 11));
      await rig.ack(first);
      rig.send(rig.state(2, 12), id);
      await gate.reached;
      const third = rig.send(rig.state(3, 13));
      await rig.ack(third);
      await waitFor(async () => (await rig.cursor()) === 11, { timeout: 5_000 });
      expect(rig.acks.has(id)).toBe(false);
      gate.release();
      await rig.ack(id);
      await rig.server.settle();
      expect(await rig.cursor()).toBe(13);
    } finally {
      await rig.close();
    }
  });

  it("withholds ACK until the handling transaction commits", async () => {
    const rig = await socketLaneRig(env);
    const id = crypto.randomUUID(),
      gate = rig.hold(id, "commit");
    try {
      rig.send(rig.state(0, 11), id);
      await gate.reached;
      await socketCheckpoint(rig.ws);
      expect(rig.acks.has(id)).toBe(false);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE signal_id=$1",
          [id],
        ),
      ).toEqual([]);
      expect(await rig.cursor()).toBe(10);
      gate.release();
      await rig.ack(id);
      await rig.server.settle();
      expect(await rig.cursor()).toBe(11);
    } finally {
      await rig.close();
    }
  });

  it("keeps two agents of one task in arrival order while the first transaction is open", async () => {
    const rig = await socketLaneRig(env);
    const id = crypto.randomUUID(),
      gate = rig.hold(id);
    try {
      rig.send(rig.state(0, 11), id);
      await gate.reached;
      const second = rig.send(rig.state(1, 12));
      await socketCheckpoint(rig.ws);
      expect(rig.seen.has(second)).toBe(false);
      expect(rig.acks.has(second)).toBe(false);
      gate.release();
      await rig.ack(id);
      await rig.ack(second);
      await rig.server.settle();
      expect(await rig.cursor()).toBe(12);
    } finally {
      await rig.close();
    }
  });

  it("orders ActiveAgents after running lanes and before later task frames", async () => {
    const snapshotGate = makeGate();
    const rig = await socketLaneRig(env, { holdSnapshot: snapshotGate });
    const id = crypto.randomUUID(),
      gate = rig.hold(id);
    try {
      rig.send(rig.state(0, 11), id);
      await gate.reached;
      const barrierId = rig.send(rig.snapshot(11));
      const later = rig.send(rig.state(2, 12));
      await socketCheckpoint(rig.ws);
      expect(rig.seen.has(barrierId)).toBe(false);
      expect(rig.seen.has(later)).toBe(false);
      gate.release();
      await snapshotGate.reached;
      await socketCheckpoint(rig.ws);
      expect(rig.seen.has(later)).toBe(false);
      snapshotGate.release();
      await rig.ack(later);
      await rig.server.settle();
      expect(await rig.cursor()).toBe(12);
    } finally {
      await rig.close();
    }
  });

  it("ACKs an allowlisted receipt while its real postcommit publication is held", async () => {
    const rig = await socketLaneRig(env),
      gate = makeGate();
    const publish = eventPublisher.publishInsertedTaskEventToUi;
    const spy = vi
      .spyOn(eventPublisher, "publishInsertedTaskEventToUi")
      .mockImplementation(async (...args) => {
        gate.arrive();
        await gate.released;
        return publish(...args);
      });
    try {
      const id = rig.send(rig.state(0, 11));
      await gate.reached;
      await rig.ack(id);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE signal_id=$1 AND result='completed'",
          [id],
        ),
      ).toHaveLength(1);
      gate.release();
      await rig.server.settle();
    } finally {
      gate.release();
      spy.mockRestore();
      await rig.close();
    }
  });

  it("ACKs a push report after its root COMMIT while publication is held", async () => {
    const rig = await pushLaneRig(env),
      id = crypto.randomUUID(),
      commit = rig.hold(id, "commit");
    try {
      rig.sendReport(id);
      await commit.reached;
      await socketCheckpoint(rig.ws);
      expect(rig.ackLog).not.toContain(id);
      expect(await rig.committed(id)).toMatchObject({ receipts: null, push: "running" });

      commit.release();
      await rig.publication.reached;
      await rig.ack(id);
      const held = await rig.committed(id);
      expect(held).toMatchObject({ receipts: ["completed"], push: "succeeded", requests: 0 });
      expect(held.owner).not.toBe("succeeded");

      rig.publication.release();
      await rig.server.settle();
      expect(await rig.committed(id)).toEqual(PUBLISHED);
      expect(rig.ackLog.filter((acked) => acked === id)).toHaveLength(1);
      expect(createdPullRequests(rig.commands)).toBe(1);
    } finally {
      await rig.close();
    }
  });

  it("holds a push report ACK through its postcommit publication without early ACK headroom", async () => {
    // 64 ordinary frames and two reserved ones leave no early ACK capacity.
    const rig = await pushLaneRig(env, { admission: { limits: { maxPendingDurableFrames: 66 } } }),
      id = crypto.randomUUID();
    try {
      rig.sendReport(id);
      await rig.publication.reached;
      await socketCheckpoint(rig.ws);
      expect(await rig.committed(id)).toMatchObject({
        receipts: ["completed"],
        push: "succeeded",
        requests: 0,
      });
      expect(rig.ackLog).not.toContain(id);

      rig.publication.release();
      await rig.ack(id);
      expect(await rig.committed(id)).toEqual(PUBLISHED);
    } finally {
      await rig.close();
    }
  });

  it("starts a later frame of one push only after the report's publication returns", async () => {
    const entry: { read?: () => Promise<string> } = {},
      ownerAtEntry: string[] = [];
    const rig = await pushLaneRig(env, {
      onHandlerEntry: async (signal) => {
        if (signal.type === "PrePushHookStarted" && entry.read)
          ownerAtEntry.push(await entry.read());
      },
    });
    const id = crypto.randomUUID();
    entry.read = async () => (await rig.committed(id)).owner;
    try {
      rig.sendReport(id);
      await rig.publication.reached;
      const later = rig.send({
        type: "PrePushHookStarted",
        pushId: rig.pushId,
        branch: rig.branch,
        timeoutSecs: 600,
      });
      await socketCheckpoint(rig.ws);
      expect(rig.seen.has(later)).toBe(false);

      rig.publication.release();
      await rig.ack(later);
      expect(ownerAtEntry).toEqual(["succeeded"]);
      expect(rig.ackLog.filter((acked) => acked === id || acked === later)).toEqual([id, later]);
    } finally {
      await rig.close();
    }
  });

  it("replays a push report after a lost ACK and publishes it once", async () => {
    const rig = await pushLaneRig(env),
      id = crypto.randomUUID();
    let replacement: Awaited<ReturnType<typeof reconnectLaneRig>> | undefined;
    try {
      rig.sendReport(id);
      await rig.publication.reached;
      rig.ws.terminate();
      await rig.server.settle();
      const interrupted = await rig.committed(id);
      expect(interrupted).toMatchObject({
        receipts: ["completed"],
        push: "succeeded",
        owner: "pending",
        requests: 0,
      });

      const peer = await reconnectLaneRig(rig, 10, {
        capabilities: rig.capabilities,
        reply: rig.answer,
      });
      replacement = peer;
      const acked = () => peer.ackLog.filter((signalId) => signalId === id).length;
      peer.send(rig.report, id);
      await waitFor(() => acked() === 1, { timeout: 10_000 });
      await rig.server.settle();
      expect(rig.reportOutcomes()).toMatchObject([{ ack: "completed" }, { ack: "replayed" }]);
      expect(await rig.committed(id)).toEqual(interrupted);

      const owner = must(
        (await rig.db.select().from(taskEffects).where(eq(taskEffects.id, rig.ownerId)))[0],
        "interrupted owner",
      );
      // The due time has microseconds that a Date drops.
      const due = new Date(
        Math.max(owner.availableAt.getTime(), owner.retryNotBefore?.getTime() ?? 0) + 1,
      );
      expect(
        await runEffectSweep(rig.db, { kinds: ["git_push"], effectIds: [owner.id], now: due }),
      ).toMatchObject({ claimed: 1, completed: 1 });
      const created = () => createdPullRequests([...rig.commands, ...peer.commands]);
      expect(await rig.committed(id)).toEqual(PUBLISHED);
      expect(created()).toBe(1);

      peer.send(rig.report, id);
      await waitFor(() => acked() === 2, { timeout: 10_000 });
      await rig.server.settle();
      expect(rig.reportOutcomes()).toMatchObject([
        { ack: "completed" },
        { ack: "replayed" },
        { ack: "replayed" },
      ]);
      expect(await rig.committed(id)).toEqual(PUBLISHED);
      expect(created()).toBe(1);
    } finally {
      replacement?.ws.terminate();
      await rig.close();
    }
  });

  it("commits idle, observation and non-live admission concurrently on one runtime", async () => {
    const rig = await socketLaneRig(env, { nonLiveThird: true });
    try {
      const ids = [
        rig.send(rig.state(0, 11, "idle")),
        rig.send(rig.state(2, 12)),
        rig.send(rig.state(3, 13)),
      ];
      await Promise.all(ids.map(rig.ack));
      await rig.server.settle();
      expect(await rig.cursor()).toBe(13);
    } finally {
      await rig.close();
    }
  });
  it.each(["authority", "epoch"] as const)(
    "drops a queued cursor advance after %s changes",
    async (change) => {
      const rig = await socketLaneRig(env);
      const holder = await env.session("cursor gate holder"),
        writer = await env.session("queued cursor");
      try {
        const row = must(
          (
            await env.readCommitted<{ seq: string }>(
              "SELECT active_connection_seq AS seq FROM runtimes WHERE id=$1",
              [rig.runtime.runtimeId],
            )
          )[0],
          "connection sequence",
        );
        const authority = sessionAuthority(
          rig.runtime.runtimeId,
          rig.connectionId,
          Number(row.seq),
        );
        await holder.query("BEGIN");
        await holder.query(
          "SELECT runtime_id FROM runtime_authority_gates WHERE runtime_id=$1 FOR UPDATE",
          [rig.runtime.runtimeId],
        );
        const advance = advanceRuntimeSignalPrefix(writer.db, authority, rig.streamEpoch, 20);
        await env.waitUntilBlocked(writer);
        if (change === "authority")
          await holder.query(
            "UPDATE runtimes SET active_connection_id=$2, active_connection_seq=active_connection_seq+1 WHERE id=$1",
            [rig.runtime.runtimeId, crypto.randomUUID()],
          );
        else
          await holder.query(
            "UPDATE runtime_state_stream_cursors SET epoch=$2 WHERE runtime_id=$1",
            [rig.runtime.runtimeId, crypto.randomUUID()],
          );
        await holder.query("COMMIT");
        await advance;
        expect(await rig.cursor()).toBe(10);
      } finally {
        await holder.query("ROLLBACK");
        await rig.close();
      }
    },
  );

  it("refreshes the ping lease and commits telemetry while a lane holds authority", async () => {
    const rig = await socketLaneRig(env),
      id = crypto.randomUUID();
    const gate = rig.hold(id);
    try {
      rig.send(rig.state(0, 11), id);
      await gate.reached;
      const count = rig.pingCount();
      rig.ws.ping();
      await waitFor(() => rig.pingCount() > count);
      const owner = must(rig.owners[2], "usage owner");
      const usage = rig.send({
        type: "TokenUsage",
        agentId: owner.agentId,
        executionGeneration: 1,
        spawnIncarnationId: owner.spawnIncarnationId,
        usage: {
          inputTokens: 17,
          outputTokens: 3,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      });
      await waitFor(() => rig.finished.has(usage));
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE agent_id=$1 AND event_type='TokenUsage'",
          [Number(owner.agentId)],
        ),
      ).toHaveLength(1);
      expect(rig.acks.has(id)).toBe(false);
      expect(rig.acks.has(usage)).toBe(false);
      gate.release();
      await rig.ack(id);
    } finally {
      await rig.close();
    }
  });

  it("runs an authority-only lane while another task owns capacity", async () => {
    const rig = await socketLaneRig(env, { nonLiveThird: true }),
      id = crypto.randomUUID();
    const gate = rig.hold(id, "capacity");
    try {
      rig.send(rig.state(3, 11), id);
      await gate.reached;
      const owner = must(rig.owners[0], "authority-only owner");
      const other = rig.send({
        type: "InputSent",
        ...owner,
        text: "unrelated task",
        timestamp: new Date().toISOString(),
      });
      await rig.ack(other);
      expect(rig.acks.has(id)).toBe(false);
      gate.release();
      await rig.ack(id);
      await rig.server.settle();
    } finally {
      await rig.close();
    }
  });
  it("finishes takeover behind authority holders and drops queued stale work without a capacity-lock deadlock", async () => {
    const rig = await socketLaneRig(env, { nonLiveThird: true });
    const id = crypto.randomUUID(),
      gate = rig.hold(id, "capacity");
    const scheduler = await env.session("scheduler capacity admission");
    const { lockRuntimeCapacity } = await import("@/server/task-state/runtime-capacity");
    // Keep the old task lane occupied after its transaction releases authority.
    // The takeover can then commit before the queued frame starts; a capacity
    // lock alone permits that frame to race the takeover after the first commit.
    const laneGate = makeGate();
    const onSignal = runtimeWebSocketDeps.onSignal;
    const laneSpy = vi
      .spyOn(runtimeWebSocketDeps, "onSignal")
      .mockImplementation(async (signal, ctx) => {
        const result = await onSignal(signal, ctx);
        if (ctx.signalId === id) {
          laneGate.arrive();
          await laneGate.released;
        }
        return result;
      });
    let replacement: WebSocket | undefined;
    let scheduledDone: Promise<PromiseSettledResult<void>[]> | undefined;
    const admissionTrace = instrumentPostgresPool(rig.db.$client);
    admissionTrace.start();
    try {
      rig.send(rig.state(3, 11), id);
      await gate.reached;
      const stale = rig.send(rig.state(3, 12));
      const scheduled = scheduler.db.transaction(async (tx) => {
        const row = await lockRuntimeCapacity(tx, rig.runtime.runtimeId);
        expect(row?.id).toBe(rig.runtime.runtimeId);
      });
      scheduledDone = Promise.allSettled([scheduled]);
      await env.waitUntilBlocked(scheduler);
      const newConnection = crypto.randomUUID();
      replacement = new WebSocket(`ws://127.0.0.1:${String(rig.server.port)}/ws/runtime`);
      const socket = replacement,
        acks = new Set<string>();
      socket.on("message", (raw) => {
        const frame = JSON.parse(
          Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8"),
        ) as { kind?: string; commandId?: string };
        const ack = signalAckSchema.safeParse(frame);
        if (ack.success) acks.add(ack.data.signalId);
        if (frame.kind === "command" && frame.commandId)
          socket.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: frame.commandId,
              accepted: true,
            }),
          );
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      socket.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            ...rig.runtime,
            connectionId: newConnection,
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            capabilities: [],
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: "opus" },
                  { efforts: [], id: "sonnet" },
                ],
              },
            ],
          }),
        ),
      );
      await waitFor(() =>
        rolledBackSkip(admissionTrace.queries, (sql) =>
          sql.includes('from "runtime_authority_gates"'),
        ),
      );
      expect(admissionTrace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);

      expect(
        (
          await env.readCommitted<{ connection: string }>(
            "SELECT active_connection_id AS connection FROM runtimes WHERE id=$1",
            [rig.runtime.runtimeId],
          )
        )[0]?.connection,
      ).toBe(rig.connectionId);
      gate.release();
      await scheduled;
      await laneGate.reached;
      await socket.waitForAdmission();
      laneGate.release();
      socket.send(
        JSON.stringify(
          signalEnvelope(
            activeAgentsSignal(
              rig.owners.map((owner) => ({ ...owner, pid: 1234, state: "working" })),
              newConnection,
              { streamEpoch: rig.streamEpoch, stateSequenceHighWater: 11 },
            ),
          ),
        ),
      );
      const inputId = crypto.randomUUID();
      socket.send(
        JSON.stringify(
          signalEnvelope(
            {
              type: "InputSent",
              ...must(rig.owners[0], "new session owner"),
              text: "new session",
              timestamp: new Date().toISOString(),
            },
            inputId,
          ),
        ),
      );
      await waitFor(() => acks.has(inputId), { timeout: 10_000 });
      await rig.server.settle();
      expect(
        (
          await env.readCommitted<{ connection: string }>(
            "SELECT active_connection_id AS connection FROM runtimes WHERE id=$1",
            [rig.runtime.runtimeId],
          )
        )[0]?.connection,
      ).toBe(newConnection);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE signal_id=$1",
          [stale],
        ),
      ).toEqual([]);
      expect(rig.acks.has(stale)).toBe(false);
    } finally {
      gate.release();
      laneGate.release();
      if (scheduledDone) await scheduledDone;
      admissionTrace.restore();
      laneSpy.mockRestore();
      replacement?.terminate();
      await rig.close();
    }
  });
  it("retries a receipt after a real 55P03 task wait and ACKs it on the same socket", async () => {
    const rig = await socketLaneRig(env);
    const holder = await env.session("receipt task lock timeout holder");
    const owner = must(rig.fixtures[0], "receipt timeout task");
    const id = crypto.randomUUID();
    const signal = rig.state(0, 11);
    const locked = makeGate();
    let code: string | undefined;
    const original = runtimeWebSocketDeps.onSignal;
    const observed = vi
      .spyOn(runtimeWebSocketDeps, "onSignal")
      .mockImplementation(async (frame, ctx) => {
        try {
          return await original(frame, ctx);
        } catch (error) {
          if (ctx.signalId === id) code = describeDbError(error)?.code;
          throw error;
        }
      });
    const holding = holder.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id=${owner.taskId} FOR UPDATE`);
      locked.arrive();
      await locked.released;
    });
    const done = Promise.allSettled([holding]);
    const receiptTrace = instrumentPostgresPool(rig.db.$client);
    receiptTrace.start();
    try {
      await locked.reached;
      rig.send(signal, id);
      let waitingPid: number | undefined;
      await waitFor(
        async () => {
          const rows = await env.readCommitted<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1 = ANY(pg_blocking_pids(pid))",
            [holder.pid],
          );
          waitingPid = rows[0]?.pid;
          return waitingPid !== undefined;
        },
        { timeout: 1800, message: "receipt never waited on the held task row" },
      );
      expect(
        receiptTrace.queries.some(
          (query) =>
            query.backendPid === waitingPid &&
            query.completedAt === undefined &&
            query.sql.includes('from "tasks"') &&
            /for no key update/i.test(query.sql),
        ),
      ).toBe(true);
      // The 2s lock_timeout attempt fails and is retried inside the lane.
      await waitFor(
        () =>
          receiptTrace.queries.some(
            (query) => query.backendPid === waitingPid && query.errorCode === "55P03",
          ),
        { timeout: 5000, message: "receipt never hit lock_timeout" },
      );
      expect(rig.ws.readyState).toBe(WebSocket.OPEN);
      expect(rig.acks.has(id)).toBe(false);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE runtime_id=$1 AND signal_id=$2",
          [rig.runtime.runtimeId, id],
        ),
      ).toEqual([]);
      expect(await rig.cursor()).toBe(10);
      locked.release();
      await holding;
      await waitFor(() => rig.acks.has(id), { timeout: 15_000 });
      await rig.server.settle();
      expect(code).toBeUndefined();
      expect(rig.ws.readyState).toBe(WebSocket.OPEN);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE runtime_id=$1 AND signal_id=$2 AND result='completed'",
          [rig.runtime.runtimeId, id],
        ),
      ).toHaveLength(1);
      expect(await rig.cursor()).toBe(11);
    } finally {
      locked.release();
      await done;
      receiptTrace.restore();
      observed.mockRestore();
      await rig.close();
      await holder.end();
    }
  });

  it("reconnects after an unapplied lower frame while retaining a committed higher receipt", async () => {
    const rig = await socketLaneRig(env),
      id = crypto.randomUUID(),
      gate = rig.hold(id);
    const admin = await env.session("not-applied injection");
    let replacement: Awaited<ReturnType<typeof reconnectLaneRig>> | undefined;
    try {
      const agentId = Number(must(rig.owners[0], "unapplied owner").agentId);
      await admin.query(
        "CREATE FUNCTION refuse_lane_owner_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
      );
      await admin.query(
        `CREATE TRIGGER refuse_lane_owner_update BEFORE UPDATE ON agents FOR EACH ROW WHEN (OLD.id = ${String(agentId)}) EXECUTE FUNCTION refuse_lane_owner_update()`,
      );
      const lower = rig.state(0, 11);
      rig.send(lower, id);
      await gate.reached;
      const higher = rig.send(rig.state(2, 12));
      await rig.ack(higher);
      expect(await rig.cursor()).toBe(10);
      gate.release();
      await waitFor(() => rig.ws.readyState === WebSocket.CLOSED, { timeout: 10_000 });
      expect(rig.acks.has(id)).toBe(false);
      expect(await rig.cursor()).toBe(10);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE signal_id=$1",
          [id],
        ),
      ).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT signal_id FROM runtime_signal_receipts WHERE signal_id=$1 AND result='completed'",
          [higher],
        ),
      ).toHaveLength(1);
      await admin.query("DROP TRIGGER refuse_lane_owner_update ON agents");
      replacement = await reconnectLaneRig(rig, 12);
      replacement.send(lower, id);
      await waitFor(() => replacement?.acks.has(id), { timeout: 10_000 });
      expect(await rig.cursor()).toBe(12);
    } finally {
      await admin.query("DROP TRIGGER IF EXISTS refuse_lane_owner_update ON agents");
      await admin.query("DROP FUNCTION IF EXISTS refuse_lane_owner_update()");
      replacement?.ws.terminate();
      await rig.close();
    }
  });

  it("replays an exact completed receipt after reconnect before its cursor advance", async () => {
    const rig = await socketLaneRig(env),
      id = crypto.randomUUID();
    let replacement: Awaited<ReturnType<typeof reconnectLaneRig>> | undefined;
    try {
      const row = must(
        (
          await env.readCommitted<{ seq: string }>(
            "SELECT active_connection_seq AS seq FROM runtimes WHERE id=$1",
            [rig.runtime.runtimeId],
          )
        )[0],
        "connection sequence",
      );
      const signal = rig.state(0, 11);
      const outcome = await handleRuntimeSignal(
        signal,
        testSignalContext({
          runtimeId: rig.runtime.runtimeId,
          connectionId: rig.connectionId,
          signalId: id,
          sessionAuthority: sessionAuthority(
            rig.runtime.runtimeId,
            rig.connectionId,
            Number(row.seq),
          ),
        }),
      );
      expect(outcome.ack).toBe("completed");
      expect(await rig.cursor()).toBe(10);
      const before = await env.readCommitted(
        "SELECT id FROM events WHERE task_id=$1 AND event_type='AgentStateChanged'",
        [must(rig.fixtures[0], "replay task").taskId],
      );
      replacement = await reconnectLaneRig(rig, 10);
      replacement.send(signal, id);
      await waitFor(() => replacement?.acks.has(id), { timeout: 10_000 });
      await rig.server.settle();
      expect(await rig.cursor()).toBe(11);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id=$1 AND event_type='AgentStateChanged'",
          [must(rig.fixtures[0], "replay task").taskId],
        ),
      ).toEqual(before);
    } finally {
      replacement?.ws.terminate();
      await rig.close();
    }
  });
  it("freezes the coordinator repository frontier above a held runtime prefix and invalidates its next fact", async () => {
    const rig = await socketLaneRig(env),
      id = crypto.randomUUID(),
      gate = rig.hold(id);
    const commands = await import("@/server/runtime/commands");
    const commandSpy = checkedSpyOn(commands, "sendRuntimeCommand");
    try {
      const f = must(rig.fixtures[1], "repository task"),
        owner = must(rig.owners[2], "repository coordinator");
      const branch = "unc/result-frontier/coordinator",
        sha = "a".repeat(40);
      await seedVerifiedGitCoordinator(rig.db, f);
      await updateTaskPolicy(rig.db, f.taskId, {
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      await rig.db
        .update(agents)
        .set({ branchName: branch })
        .where(eq(agents.id, Number(owner.agentId)));
      await rig.db.insert(artifacts).values({
        seq: 1,
        id: crypto.randomUUID(),
        projectId: f.projectId,
        taskId: f.taskId,
        agentId: Number(owner.agentId),
        type: "commit",
        title: "Frozen head",
        refData: { sha, branch, message: "Frozen head" },
      });
      rig.send(rig.state(0, 11), id);
      await gate.reached;
      const repository = (sequence: number, head: string): RuntimeSignal => ({
        uncommittedOnly: true as const,
        type: "WorktreeChanged",
        agentId: owner.agentId,
        executionGeneration: 1,
        spawnIncarnationId: owner.spawnIncarnationId,
        streamEpoch: rig.streamEpoch,
        stateSequence: sequence,
        dirty: false,
        changedFiles: [],
        assignedBranch: branch,
        assignedBranchHead: head,
      });
      const committed = rig.send(repository(12, sha));
      await rig.ack(committed);
      expect(await rig.cursor()).toBe(10);
      commandSpy.mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "probe-frontier",
        accepted: true,
        result: {
          gitBacked: true,
          head: sha,
          branch,
          dirty: false,
          assignedBranch: branch,
          assignedBranchHead: sha,
        },
      });
      const { freezeResultRepositoryEvidence } =
        await import("@/server/engine/results/publication-intent");
      const { resolveResultPolicy } = await import("@/server/engine/results/policy");
      const frozen = must(
        await freezeResultRepositoryEvidence(rig.db, {
          taskId: f.taskId,
          projectId: f.projectId,
          policy: await resolveResultPolicy(rig.db, f.taskId),
        }),
        "frozen repository",
      );
      expect(frozen.runtimeStreamBarrier).toMatchObject({
        source: "control_plane",
        stateSequenceHighWater: 12,
      });
      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      const submitted = await commitResultSubmission(rig.db, {
        taskId: f.taskId,
        projectId: f.projectId,
        coordinatorAgentId: Number(owner.agentId),
        executionGeneration: 1,
        expectedCycle: 1,
        request: { commandId: crypto.randomUUID(), summary: "Frontier Result", include: [] },
        repository: frozen,
      });
      commandSpy.mockRestore();
      const next = rig.send(repository(13, "b".repeat(40)));
      await rig.ack(next);
      expect(
        (
          await rig.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attemptId))
        )[0]?.state,
      ).toBe("invalidated");
      gate.release();
      await rig.ack(id);
      await rig.server.settle();
    } finally {
      commandSpy.mockRestore();
      await rig.close();
    }
  });
  it("replays live evidence for a direct approved release without another wake", async () => {
    const rig = await socketLaneRig(env),
      id = crypto.randomUUID();
    try {
      const { seedQueuedApprovedPlan } = await import("../helpers/scheduler-queue");
      const { releaseApprovedPlan } = await import("@/server/engine/plan");
      const f = await seedQueuedApprovedPlan(rig.db, {
        sourceRuntimeId: rig.runtime.runtimeId,
        targetRuntimeId: rig.runtime.runtimeId,
        accountId: must(rig.fixtures[0], "runtime account").accountId,
        userId: must(rig.fixtures[0], "runtime user").userId,
      });

      await rig.db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID(), pid: 1234 })
        .where(eq(agents.id, f.coordinator.id));
      await releaseApprovedPlan(rig.db, { taskId: f.taskId });
      const owner = must(
        (await rig.db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0],
        "release owner",
      );
      const incarnation = must(owner.turnIncarnationId, "release incarnation");
      await rig.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: owner.id,
          dedupeKey: `test-live-release:${id}`,
          previousLifecycleEventId: owner.lastLifecycleEventId,
          source: "system",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId: owner.id,
            runtimeId: rig.runtime.runtimeId,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: incarnation,
            turnEpoch: owner.turnEpoch,
            state: "working",
            stateSource: "control_plane",
          },
        }),
      );
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(owner.id),
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: incarnation,
        turnEpoch: owner.turnEpoch,
        streamEpoch: rig.streamEpoch,
        stateSequence: 11,
        state: { newState: "working" },
      };
      rig.send(signal, id);
      await rig.ack(id);
      await rig.server.settle();
      const settled = must(
        (await rig.db.select().from(agents).where(eq(agents.id, owner.id)))[0],
        "settled release",
      );
      expect(settled.state).toBe("working");
      const count = (
        await rig.db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_wake")))
      ).length;
      rig.acks.delete(id);
      rig.send(signal, id);
      await rig.ack(id);
      await rig.server.settle();
      expect((await rig.db.select().from(agents).where(eq(agents.id, owner.id)))[0]).toEqual(
        settled,
      );
      expect(
        await rig.db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
      ).toHaveLength(count);
    } finally {
      await rig.close();
    }
  });
});
