import deferredSourceSql from "../fixtures/chat-deferred-source-sql.json";
import type { SqlOwnedFrame, SqlReceiptOwner, SqlSpawnOwner } from "./sql-budget";
import { completeTaskEntityRecomputeSelect } from "@/server/task-state/entity-recompute";
import { isDeepStrictEqual } from "node:util";
import { taskEntitySchema } from "@/lib/task-state/entity";
import { taskEntityActionTargetEnum, taskEntityLazySliceEnum } from "@/lib/task-entity-frame";
import * as taskAccess from "@/server/trpc/access";
import { createPatHostRetirementJob } from "@/server/engine/pat-host-retirement";
/* eslint-disable @typescript-eslint/no-restricted-types -- the harness narrows module exports, raw socket frames and console arguments at the test boundary */
/**
 * Real-stack SQL budget harness shared by the `*-sql-budget.postgres.test.ts`
 * specs. One `createSqlBudgetHarness()` per `describePostgres` installs:
 * - an instrumented pool (`trace`) labelled by `sqlPhaseLabel`, the app DB on
 *   it, and an unrecorded `observer` pool for fixture reads;
 * - phase spies (`runAfterCommit` → `delivery:<label>`, `runBrowserCommand`
 *   entry, event publication), optionally `effect:<kind>` around every effect
 *   handler and `signal:<type>` around every runtime signal;
 * - the runtime WebSocket server with `/ws/ui` and `/ws/user` upgrades, a
 *   recorder of every control-plane → runtime command at its socket write;
 * - the registered due-work jobs, the closed due-work inventory (catalog,
 *   special queues, private descriptors, self-rearming queues) and each job's
 *   empty-database poll;
 * - run cutting (`openRun`/`closeRun`) into checkpoint buckets, the
 *   `<prefix> {row}` report line and the `UNC_SQL_BUDGET_BASELINE` table.
 *
 * Checkpoint semantics: `sql-budget.ts`. Budgets: `tests/concurrency/sql-budgets.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  and,
  eq,
  getColumns,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { claimExpiredRuntimeConnections } from "@/server/runtime/connection-lease-expiry";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { RawData } from "ws";
import type { Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import { setTestDb, type AppDb } from "@/server/db/client";
import * as dbRetry from "@/server/db/retry";
import {
  agentDataRemovals,
  agents,
  appRelations,
  externalFailureBlockedWork,
  gitPushRequests,
  integrationChangeEvents,
  integrationChannelRebinds,
  integrationOauthTokens,
  integrationDeliveryFailures,
  integrationOutbox,
  integrationStatusRefreshes,
  pendingAgentInputs,
  pendingInputCancellations,
  projectSubscriptions,
  replicaPublicationRecoveries,
  resultAttempts,
  resultInputInvalidationIntents,
  runtimes,
  schedulerServiceWakeups,
  taskEffects,
  taskHandoffs,
  tasks,
  userNotifications,
  webhookDeliveries,
} from "@/server/db/schema";
import { closedTaskOrphanSql } from "@/server/engine/pending-input-outbox";
import { releasedResultPublicationSql } from "@/server/engine/results/publication-request";
import { flushBackgroundWork } from "@/server/engine/background";
import { ACTIVE_GIT_PUSH_STATES } from "@/server/engine/git-push-requests";
import * as drainLanes from "@/server/engine/pending-input-drain-lanes";
import * as eventPublisher from "@/server/engine/events";
import { drainTaskTelemetryPublications } from "@/server/engine/task-telemetry-publication";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { ReplicaTransport } from "@/server/replica/transport";
import { currentPublicationBatch, type PublicationBatch } from "@/server/replica/publication-batch";
import { publicationGateTimeouts } from "@/server/replica/publication-gate";
import { LAZY_PUBLICATION_SOURCES, SQL_BUDGETS } from "../concurrency/sql-budgets";
import {
  BrowserPublications,
  browserPublications,
  installBrowserPublications,
} from "@/server/replica/browser";
import { localReadySessions, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import * as dueWork from "@/server/scheduler/due-work";
import { discover, type Lane } from "@/server/integrations/forge/machine-discovery";
import { listRemoteForgeSeedTargets } from "@/server/integrations/forge/loop-seeds";
import {
  projectGitRemotes,
  projectHookCleanups,
  projectHookReconciles,
  projectWebhookRegistrations,
  accountIntegrations,
  githubAppInstallationReconciles,
} from "@/server/db/schema";
import * as dueWorkColumns from "@/server/scheduler/due-work-columns";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import { claimDueWakeups, completeWakeup } from "@/server/scheduler/wakeups";
import { idleClaimProbe, sharesIdleProbeTurn } from "@/server/scheduler/idle-claim-probe";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import * as deferredDispatch from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import * as effectSettlement from "@/server/task-state/effects/settlement";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { effectiveEffectDueSql } from "@/server/task-state/effects/eligibility";
import { effectRoutingSql } from "@/server/task-state/effects/lanes";
import { EFFECT_HANDLERS, reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import * as commandOutcome from "@/server/task-state/command-outcome";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import * as mcpAuthRequest from "@/server/mcp/auth-request";
import { handleMcpRequest } from "@/server/mcp/handler";
import { tryHandleUiUpgrade } from "@/server/ui/connection";
import { uiSubscriberCountForTests } from "@/server/ui/hub";
import { hasUserSubscribers } from "@/server/ui/user-hub";
import { tryHandleUserUpgrade } from "@/server/ui/user-connection";
import { must, waitFor } from "./assert";
import { scaffoldTask, signUpAndCreateOrganization, type ScaffoldOpts } from "./fixtures";
import type { ScaffoldResult } from "./fixtures";
import { seedAgentLifecycleProjection } from "./lifecycle";
import { createPostgresTestEnv, instrumentPostgresPool, type PostgresTestEnv } from "./postgres";
import { replicaTestNetwork } from "./replica";
import { withStagedDeliveryRunner } from "./staged-delivery-runner";
import { seedVerifiedGitAgents, FIXTURE_GIT_ROUTE } from "./verified-git-execution";
import { createTestRuntime } from "./runtime-fixtures";
import { formatTaskSessionClaimForTest } from "./session-claims";
import { activeAgentsSignal, signalEnvelope, TEST_RUNTIME_INSTANCE_ID } from "./runtime-signal";
import WebSocket from "./runtime-test-websocket";
import { socketCheckpoint, startRuntimeWsTestServer } from "./runtime-ws-server";
import {
  accumulateSqlBudgetRuns,
  assertCleanTransactions,
  assertSqlBudget,
  currentSqlPhase,
  formatSqlReport,
  inSqlPhase,
  normalizeSql,
  setSqlPhase,
  sqlCounts,
  sqlMark,
  sqlPhaseLabel,
  sqlSlice,
  sqlSliceByTransactionOrigin,
  topDuplicatesCell,
  UNSCOPED_SQL_PHASE,
  type SqlBudget,
  type SqlCheckout,
  type SqlMark,
  type SqlQuery,
  type SqlSlice,
  writeSqlBudgetSection,
} from "./sql-budget";

export const SQL_BUDGET_ADAPTERS = [
  { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "opus" }] },
];
const PASSWORD = "sql-budget-password";

export type Trace = ReturnType<typeof instrumentPostgresPool>;

/** Drive the real registry and timer through one wake, counting physical PostgreSQL I/O. */
async function assertPostWakeIdleSweep(
  env: PostgresTestEnv,
  backgroundRefresh: boolean,
  matched: SqlSlice,
) {
  const pool = env.pool(20);
  const connection = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
  const verdicts = new Map<SqlQuery, unknown[]>();
  const isBundle = (query: SqlQuery) => query.sql.includes(" AS idle_probe_job, EXISTS(");
  const driver = instrumentPostgresPool(pool, {
    label: sqlPhaseLabel,
    captureParameters: (query) => {
      const positions = [
        ...query.matchAll(/SELECT \$(\d+)::text AS idle_probe_job, EXISTS\(/g),
      ].map(([, parameter]) => Number(parameter) - 1);
      return positions.length ? positions : false;
    },
    captureFixtureOwnership: (query, rows) => {
      if (isBundle(query)) verdicts.set(query, [...rows]);
      return undefined;
    },
  });
  const claims: { name: string; at: number; label: string; idle: boolean; worked: boolean }[] = [];
  const pending = new Set<Promise<void>>();
  const failures: { name: string; error: Error }[] = [];
  // The runner uses wall time; per-lane sweep throttles use monotonic time.
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const origin = Date.now();
  function record<T extends dueWork.DueWorkClaimPass | readonly unknown[]>(
    name: string,
    handle: AppDb,
    claim: () => Promise<T>,
  ): Promise<T> {
    const at = Date.now() - origin;
    const label = `runner:${at}:${name}`;
    const idle = idleClaimProbe(handle);
    // Some jobs return a lazy Drizzle query. Await it inside the attribution scope.
    const result = inSqlPhase(label, async () => await claim(), { absolute: true });
    const settled = result.then(
      (value) => {
        const worked = "worked" in value ? value.worked : value.length > 0;
        claims.push({ name, at, label, idle, worked });
      },
      () => undefined,
    );
    pending.add(settled);
    void settled.then(() => {
      pending.delete(settled);
    });
    return result;
  }
  const registerJob = dueWork.registerDueWorkJob;
  const registerPass = dueWork.registerDueWorkPassJob;
  const jobSpy = vi.spyOn(dueWork, "registerDueWorkJob").mockImplementation((job) =>
    registerJob({
      ...job,
      claim: (db, args, signal) => record(job.name, db, () => job.claim(db, args, signal)),
    }),
  );
  const passSpy = vi.spyOn(dueWork, "registerDueWorkPassJob").mockImplementation((job) =>
    registerPass({
      ...job,
      claim: (db, args) => record(job.name, db, () => job.claim(db, args)),
    }),
  );
  let stopJobs: (() => void) | undefined;
  let runner: ReturnType<typeof dueWork.startDueWorkRunner> | undefined;
  const settle = async () => {
    // At a fixed timer instant let the actual driver and the watchdog promises finish.
    await new Promise<void>((done) => setImmediate(done));
    while (pending.size) await Promise.all(pending);
    await new Promise<void>((done) => setImmediate(done));
  };
  try {
    stopJobs = registerSchedulerDueWorkJobs(connection, {
      includeBackgroundRefresh: backgroundRefresh,
    });
    jobSpy.mockRestore();
    passSpy.mockRestore();
    const names = dueWork.registeredDueWorkJobs();
    const cohort = names.filter(sharesIdleProbeTurn).sort();
    expect(cohort).toHaveLength(16);
    const independent = new Set(names.filter((name) => !sharesIdleProbeTurn(name)));
    const expected = new Map(
      [...independent].map((name) => {
        const label = `backoff:${name}`;
        return [
          name,
          {
            statements: matched.queries.filter((q) => q.label === label).length,
            checkouts: matched.checkouts.filter((c) => c.label === label).length,
          },
        ] as const;
      }),
    );
    const measured = new Map<string, SqlSlice>();
    const sweep: SqlSlice = { queries: [], checkouts: [] };
    const target = "git-push-deadline";
    const completeTurns: number[] = [];
    driver.start();
    runner = dueWork.startDueWorkRunner(connection, {
      now: () => new Date(0),
      onError: (name, error) => {
        failures.push({ name, error });
      },
    });
    await settle();
    for (let at = 500; at <= 180_000; at += 500) {
      const priorClaims = claims.length;
      const mark = sqlMark(driver);
      await vi.advanceTimersByTimeAsync(500);
      await settle();
      const tickClaims = claims.slice(priorClaims);
      expect(failures).toEqual([]);
      expect(tickClaims.filter((claim) => claim.worked)).toEqual([]);
      if (at === 23_500) wakeDueWorkJobs([target]);
      if (at < 39_000) continue;
      const tick = sqlSlice(driver, mark);
      const reads = tick.queries.filter(isBundle);
      if (at === 39_000 || at === 47_000) {
        const bundle = must(reads[0], `post-wake bundle at ${at}`);
        expect(reads).toHaveLength(1);
        expect(bundle.parameters?.filter((value) => typeof value === "string").sort()).toEqual(
          cohort,
        );
        expect(bundle.rowCount).toBe(cohort.length);
        expect(verdicts.get(bundle)).toEqual(
          expect.arrayContaining(cohort.map((name) => ({ idle_probe_job: name, present: false }))),
        );
        expect(
          tickClaims
            .filter(({ name }) => sharesIdleProbeTurn(name))
            .map(({ name }) => name)
            .sort(),
        ).toEqual(cohort);
        const sharedCheckouts = tick.checkouts.filter(({ label }) => label === bundle.label);
        expect(sharedCheckouts).toHaveLength(1);
        expect(tick.queries.filter(({ label }) => label === bundle.label)).toEqual([bundle]);
        expect(
          tick.queries.filter(({ label }) =>
            tickClaims.some((claim) => label === claim.label && sharesIdleProbeTurn(claim.name)),
          ),
        ).toEqual([]);
        if (at === 39_000) {
          sweep.queries.push(bundle);
          sweep.checkouts.push(...sharedCheckouts);
        }
        completeTurns.push(at);
      }
      expect(
        tick.queries.filter(
          (query) => !isBundle(query) && !tickClaims.some(({ label }) => label === query.label),
        ),
      ).toEqual([]);
      for (const { name, label, idle } of tickClaims) {
        if (!idle || !independent.has(name)) continue;
        const poll = {
          queries: tick.queries.filter((q) => q.label === label && !isBundle(q)),
          checkouts: tick.checkouts.filter((c) => c.label === label),
        };
        // Include each job's periodic subpasses when their natural cadence makes them due.
        if (poll.queries.length >= (measured.get(name)?.queries.length ?? 0))
          measured.set(name, poll);
      }
      if (
        at >= 47_000 &&
        [...expected].every(
          ([name, count]) => (measured.get(name)?.queries.length ?? -1) >= count.statements,
        )
      )
        break;
    }
    expect(completeTurns).toEqual([39_000, 47_000]);
    expect(
      claims
        .filter(({ name, at }) => name === target && at > 23_500 && at <= 47_000)
        .map(({ at }) => at),
    ).toEqual([24_000, 26_000, 30_000, 31_000, 39_000, 47_000]);
    expect(new Set(measured.keys())).toEqual(independent);
    for (const [name, poll] of measured) {
      sweep.queries.push(...poll.queries);
      sweep.checkouts.push(...poll.checkouts);
      expect({ statements: poll.queries.length, checkouts: poll.checkouts.length }, name).toEqual(
        expected.get(name),
      );
    }
    console.info(
      "POST_WAKE_IDLE_SWEEP",
      backgroundRefresh,
      sqlCounts(sweep.queries, sweep.checkouts),
    );
    assertSqlBudget(
      "post-wake steady scheduled idle sweep",
      sweep.queries,
      backgroundRefresh ? SQL_BUDGETS.backedOffSweepBackgroundRefresh : SQL_BUDGETS.backedOffSweep,
      sweep.checkouts,
    );
  } finally {
    await runner?.stop();
    stopJobs?.();
    jobSpy.mockRestore();
    passSpy.mockRestore();
    driver.restore();
    vi.useRealTimers();
  }
}

export function rawText(raw: RawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/* ───────────────────────────── due-work inventory ───────────────────────────── */

interface DueDescriptor {
  table: PgTable;
  idColumn: PgColumn;
  dueColumn: PgColumn;
  claimUntilColumn: PgColumn;
  retryNotBeforeColumn?: PgColumn;
}

function sameQueue(a: DueDescriptor, b: DueDescriptor): boolean {
  return a.table === b.table && a.dueColumn === b.dueColumn;
}

function isDescriptor(value: unknown): value is DueDescriptor {
  return (
    typeof value === "object" &&
    value !== null &&
    "table" in value &&
    "dueColumn" in value &&
    "claimUntilColumn" in value &&
    "idColumn" in value
  );
}

/** Every exported due-work descriptor whose job the scheduler registers in this configuration. */
async function dueCatalog(backgroundRefresh: boolean): Promise<Map<string, DueDescriptor>> {
  const modules: Record<string, Record<string, unknown>> = {
    "scheduler/due-work-columns": dueWorkColumns,
    "scheduler/due-work-jobs": await import("@/server/scheduler/due-work-jobs"),
    "email/outbox": await import("@/server/email/outbox"),
    "engine/account-key-reseal": await import("@/server/engine/account-key-reseal"),
    "engine/fork-spawn-reissue": await import("@/server/engine/fork-spawn-reissue"),
    "engine/hard-deletion": await import("@/server/engine/hard-deletion"),
    "engine/project-quota-policy": await import("@/server/engine/project-quota-policy"),
    "mcp/live-config": await import("@/server/mcp/live-config"),
    "integrations/slack/due-work/housekeeping":
      await import("@/server/integrations/slack/due-work/housekeeping"),
    "integrations/slack/due-work/canvas":
      await import("@/server/integrations/slack/due-work/canvas"),
    "integrations/slack/canvas-round-trip-service":
      await import("@/server/integrations/slack/canvas-round-trip-service"),
    "integrations/slack/canvas-import": await import("@/server/integrations/slack/canvas-import"),
    "integrations/slack/canvas-mirror": await import("@/server/integrations/slack/canvas-mirror"),
    "engine/memory/embedding/graph-refresh":
      await import("@/server/engine/memory/embedding/graph-refresh"),
  };
  // Retention queues are not registered under NODE_ENV=test (C1c owns them); the
  // background-refresh queue only when the harness registers background refresh.
  const unregistered = new Set([
    "taskDataRetentionColumns",
    "conversationRetentionColumns",
    ...(backgroundRefresh ? [] : ["providerMergeRepairColumns"]),
  ]);
  const catalog = new Map<string, DueDescriptor>();
  const seen = new Set<DueDescriptor>();
  for (const [module, exports] of Object.entries(modules)) {
    for (const [name, value] of Object.entries(exports)) {
      if (!name.endsWith("Columns") || unregistered.has(name) || !isDescriptor(value)) continue;
      // Re-exports (due-work-jobs re-exports due-work-columns) keep their first name.
      if (seen.has(value)) continue;
      seen.add(value);
      catalog.set(`${module}.${name}`, value);
    }
  }
  return catalog;
}

/**
 * Jobs whose claim does not go through `claimDueRows`, mapped to the special
 * queue the inventory reads for them (`specialQueues`) or to a cataloged
 * descriptor. Every special queue is read by its real deadline/claim columns
 * and drained like the catalog.
 */
const FORGE_LANES = [
  "direct",
  "facts",
  "reservations",
  "tags",
  "ciWake",
  "ciLeaseWake",
  "ci",
  "ciLease",
  "parked",
  "delivery",
  "deliveryLease",
  "retention",
] as const satisfies readonly Lane[];

const SPECIAL_DUE_JOBS: Record<string, string> = {
  "pat-host-retirement": "agents.pat_host_retirement",
  "socket-free-effects": "task_effects",
  "effect-lease-recovery": "task_effects",
  "runtime-connection-lease-expiry": "runtimes.expired_connection",
  "external-failure-unblock-sweep": "external_failure_blocked_work",
  "stranded-spawn-failed-reconcile": "task_effects",
  "closed-task-pending-input-orphans": "pending_agent_inputs.closed_task_orphans",
  "released-result-publication-repair": "result_attempts.released_publication",
  // Routed task auto-start owns a durable marker independently of runtime agent admission.
  "routed-task-auto-start": "tasks.routed_start",
  "web-push": "user_notifications.push",
  "result-input-invalidation": "result_input_invalidation_intents",
  "git-push-deadline": "git_push_requests",
  "integration-outbox-dispatch": "integration_outbox",
  "integration-outbox-reconcile": "integration_outbox",
  "staged-forge-outbox-dispatch": "integration_outbox",
  "staged-forge-outbox-reconcile": "integration_outbox",
  "integration-delivery-failures": "integration_delivery_failures",
  "task-handoff-return": "task_handoffs",
  "integration-remote-forge-loop-seeds": "integration_loop_seed_demands.remote",
  "remote-hook-cleanup": "project_hook_cleanups.remote",
  "remote-hook-reconcile": "project_hook_reconciles.remote",
  "remote-hook-journal": "project_webhook_registrations.remote",
  "remote-hook-change-consumer": "integration_change_events.forge",
  "remote-hook-cleanup-expiry": "project_hook_cleanups.expiry",
  "remote-app-permission-refresh": "account_integrations.app_permissions",
  ...(Object.fromEntries(
    FORGE_LANES.map((lane) => [`forge-pinned-${lane}`, `forge-pinned-${lane}`]),
  ) as Record<string, string>),
  "mcp-oauth-refresh-replay": "integration_oauth_tokens.refresh",
  "integration-schedule-tick": "project_subscriptions.schedule",
  "integration-channel-status-refresh": "integration_status_refreshes",
  "integration-channel-rebind": "integration_channel_rebinds",
  "webhook-delivery-recovery": "webhook_deliveries.claimed",
  // Process-local request generation with no durable row; its polls are only
  // excluded from the flow when they match the empty-poll fingerprint.
  "integration-loop-seeds": "in-process",
};

/**
 * Jobs whose `claimDueRows` descriptor is module-private: the catalog takes the
 * descriptor captured from the claim, so the queue is still inventoried.
 */
const PRIVATE_DESCRIPTORS: Record<string, string> = {
  "integration-decision-group":
    "integration_inbox_deliveries.decision_due_at (routing/decision-groups.ts `columns`)",
};

/**
 * Periodic queues that re-arm themselves (`runtime-safety-check` on every
 * runtime row, `file-storage-maintenance` singleton): their due values are
 * bookkeeping, not demand a flow created.
 */
const SELF_REARMING = new Set([
  "scheduler/due-work-columns.runtimeSafetyColumns",
  // Singleton storage sweep, re-armed every 10 minutes by `seedStorageMaintenance`.
  "scheduler/due-work-jobs.storageMaintenanceColumns",
]);

/** Only the single-target deferred card statement has this object-mode result contract. */
export function deferredCardResultOwnership(query: SqlQuery, rows: readonly unknown[]) {
  const compact = (sql: string) => sql.replace(/\s+/g, " ").trim();
  if (compact(query.sql) !== compact(deferredSourceSql[9] ?? "") || rows.length !== 1)
    return undefined;
  const row = rows[0];
  if (
    !row ||
    typeof row !== "object" ||
    Array.isArray(row) ||
    Object.keys(row).length !== 2 ||
    !Object.hasOwn(row, "ordinal") ||
    !Object.hasOwn(row, "assigned_seq") ||
    !("ordinal" in row) ||
    !("assigned_seq" in row)
  )
    return undefined;
  const [ordinal, projectId, taskId] = query.parameters ?? [];
  if (
    ordinal !== 0 ||
    row.ordinal !== ordinal ||
    typeof projectId !== "string" ||
    !projectId.length ||
    typeof taskId !== "string" ||
    !taskId.length
  )
    return undefined;
  const raw = row.assigned_seq;
  const version =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^[1-9]\d*$/.test(raw)
        ? Number(raw)
        : NaN;
  return Number.isSafeInteger(version) && version > 0 ? { taskId, projectId, version } : undefined;
}

export interface DemandItem {
  key: string;
  descriptor: string;
  id: string;
  deadline: Date | null;
  detail: string;
}

/* ───────────────────────────── fake runtime ───────────────────────────── */

/** One control-plane → runtime command, recorded at its socket write. */
export interface RuntimeFrame {
  /** Exact invocation scope active at the synchronous socket write. */
  sqlPhase?: string;
  /** Monotonic timestamp at the synchronous socket write. */
  sentAt: number;
  mark: SqlMark;
  type: string;
  agentId: string | undefined;
  deliveryAttemptId: string | undefined;
  triggeringEventId: string | undefined;
  command: Record<string, unknown>;
}

export interface PeerCommand {
  commandId: string;
  type: string;
  command: Record<string, unknown>;
}

/**
 * Answers one runtime command after it is ACKed: return true when handled.
 * `ackResult` (if set) is the ACK `result` payload for that command type.
 */
export interface PeerResponder {
  ackResult?: (command: Record<string, unknown>) => Record<string, unknown> | undefined;
  after?: (command: Record<string, unknown>, peer: Peer) => void;
}

export interface Peer {
  ws: WebSocket;
  runtimeId: string;
  connectionId: string;
  streamEpoch: string;
  commands: PeerCommand[];
  /** Commands whose ACK is withheld until `ack`. */
  hold: ((command: Record<string, unknown>) => boolean) | null;
  held: string[];
  /** Per-type answers; types without an entry are ACKed with no result. */
  responders: Map<string, PeerResponder>;
  /** Exact freeze target whose exit receipt completes before its stop ACK. */
  freezeStopAgentId?: number;
  freezeStopActions: { commandId: string; stage: string }[];
  /** Dedicated socket regressions only; unset preserves the immediate ACK/exit race. */
  validatorRecycleOrder?: "ack-first" | "exit-first" | "exit-first-once";
  validatorRecycleActions: { commandId: string; stage: string; signalId?: string }[];
  ack: (commandId: string) => void;
  ordered: (signal: object) => string;
}

/** The fields of a browser socket frame the harness reads. */
interface BrowserFrame {
  type?: string;
  accountId?: string;
}

/** Identity fields shared by SpawnAgent → AgentSpawned/AgentStateChanged/AgentExited. */
function spawnIdentity(command: Record<string, unknown>) {
  return {
    agentId: String(command.agentId),
    executionGeneration: command.executionGeneration as number,
    spawnIncarnationId: command.spawnIncarnationId as string,
    turnEpoch: 0,
  };
}

function runtimeOwnerWitness(value: object) {
  return {
    agentId: "agentId" in value ? value.agentId : undefined,
    executionGeneration: "executionGeneration" in value ? value.executionGeneration : undefined,
    spawnIncarnationId: "spawnIncarnationId" in value ? value.spawnIncarnationId : undefined,
  };
}

/* ───────────────────────────── baseline rows ───────────────────────────── */

export interface BaselineCell {
  statements: number;
  transactions: number;
  rollbacks: number;
  checkouts: number;
  /** Top-5 duplicated statements of the bucket (markdown). */
  duplicates: string;
}

/**
 * Browser publication accounting of one run. A marker group is one
 * `replica_publication_recoveries` INSERT (and its DELETE): inside a writer
 * transaction, or `lazy` when a publication prepared it outside any
 * transaction. `beforeFrame` counts statements issued inside a publication
 * group before the run's first frame.
 */
export interface PublicationCounts {
  markerInserts: number;
  markerDeletes: number;
  lazyInserts: number;
  /** Most marker INSERTs in one transaction. */
  maxInsertsPerTx: number;
  broadcasts: number;
  beforeFrame: number;
  gateTimeouts: number;
}

export interface BaselineRow {
  flow: string;
  run: string;
  publication?: PublicationCounts;
  auth: BaselineCell;
  /** Pool checkouts in `total`. */
  checkouts: number;
  buckets: Record<string, BaselineCell>;
}

export interface Measurement {
  flow: string;
  run: string;
  buckets: Record<string, SqlSlice>;
  ownership?: {
    taskId: string;
    projectId: string;
    frames: SqlOwnedFrame[];
    receipts: SqlReceiptOwner[];
    spawns: SqlSpawnOwner[];
    cut: number;
  };
  publication: PublicationCounts;
  auth: SqlQuery[];
  /** Statements before the procedure body: equals `auth` when routing adds none. */
  preEntry: SqlQuery[];
  checkouts: number;
}

/** What a run drains and checks: the fixture's tasks, runtimes and browser sockets. */
/** Earliest productive boundary only; unresolved actions are not deadlines to jump across. */
export function admissibleDueFrontier(
  now: Date,
  deadlines: readonly number[],
  pendingActions: number,
): Date {
  if (pendingActions) throw new Error("unresolved runtime predecessor blocks due frontier");
  if (!deadlines.length) throw new Error("no admissible due deadline");
  return new Date(Math.max(now.getTime(), Math.min(...deadlines)));
}

/** Stable serial execution of one leased batch; the returned rows retain their leases. */
export function orderClaimedEffects<
  T extends { id: string; availableAt: Date; retryNotBefore: Date | null },
>(rows: readonly T[]): T[] {
  const due = (row: T) =>
    Math.max(row.availableAt.getTime(), row.retryNotBefore?.getTime() ?? -Infinity);
  return [...rows].sort(
    (left, right) =>
      due(left) - due(right) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
}

/** One explicit catalog claim, never background descendants or unrelated callers. */
export function createCatalogDriver() {
  const context = new AsyncLocalStorage<{ active: boolean; claimPending: boolean }>();
  return {
    claim: async <T extends { id: string; availableAt: Date; retryNotBefore: Date | null }>(
      run: () => Promise<T[]>,
    ): Promise<T[]> => {
      const scope = context.getStore();
      const ordered = scope?.active === true && scope.claimPending;
      // Consume before awaiting: concurrent/descendant calls cannot take this slot.
      if (ordered) scope.claimPending = false;
      const rows = await run();
      return ordered && scope.active ? orderClaimedEffects(rows) : rows;
    },
    lap(frontier: Date) {
      const horizon = frontier.getTime();
      return <T>(name: string, run: (tick: Date) => Promise<T>): Promise<T> => {
        const tick = new Date(horizon);
        if (name !== "socket-free-effects") return run(tick);
        const scope = { active: true, claimPending: true };
        return context.run(scope, async () => {
          try {
            return await run(tick);
          } finally {
            scope.active = false;
            scope.claimPending = false;
          }
        });
      };
    },
  };
}

/** Evidence predicate only: recorded SQL is never removed or reclassified by this guard. */
export function provenPollingOnly(evidence: {
  claims: number;
  effects: number;
  receipts: number;
  writes: number;
  unresolved: number;
  crossedEarlierBoundary: boolean;
}): boolean {
  return (
    evidence.claims === 0 &&
    evidence.effects === 0 &&
    evidence.receipts === 0 &&
    evidence.writes === 0 &&
    evidence.unresolved === 0 &&
    !evidence.crossedEarlierBoundary
  );
}

export interface RunScope {
  projectId?: string;
  taskIds: string[];
  runtimeIds: string[];
  sockets: WebSocket[];
  /**
   * `<agentId>:<deliveryAttemptId>` of inputs the fixture runtime consumed (a
   * played turn removes the row): their SendInput frames are owned by the run.
   */
  consumedDeliveries?: () => ReadonlySet<string>;
  /** Drain steps before the inventory must be closed (default 12). */
  drainSteps?: number;
  /** Join emitted runtime predecessors without choosing ACK/exit ordering. */
  exactRuntimeSignals?: boolean;
  /** Runs after each drain step's jobs and effects, untraced by convention (observer writes only). */
  afterDrainStep?: (clock: Date) => Promise<void>;
}

export interface RuntimeEffectRun {
  effectId: string;
  kind: string;
  from: SqlMark;
  to: SqlMark;
}

export interface OpenRun {
  scope: RunScope;
  baseline: Set<string>;
  framesBefore: number;
  broadcastsBefore: number;
  gateTimeoutsBefore: number;
}

export interface Account {
  headers: Headers;
  cookie: string;
  userId: string;
  accountId: string;
  user: WebSocket;
}

export interface LiveTaskFixture {
  account: Account;
  scaffold: ScaffoldResult;
  headers: Headers;
  cookie: string;
  runtime: { runtimeId: string; apiKey: string };
  peer: Peer;
  ui: WebSocket;
  user: WebSocket;
}

export interface LiveTaskOptions {
  verifiedGit?: boolean;
  /** Capabilities of this fixture's runtime beyond the suite's defaults. */
  extraCapabilities?: readonly string[];
  scaffold?: Omit<ScaffoldOpts, "accountId" | "userId" | "withRuntime">;
  /** Agents (beyond the coordinator) to report running on the runtime. */
  liveWorker?: boolean;
  /**
   * Prepare rows before the runtime connects (unmeasured). Returned agent ids
   * are made live on the runtime like the coordinator.
   */
  beforeConnect?: (scaffold: ScaffoldResult, runtimeId: string) => Promise<number[] | undefined>;
}

export interface McpToolResponse {
  result?: { isError?: boolean; content: { type: string; text: string }[] };
  error?: { message: string };
}

export interface SqlBudgetHarnessOptions {
  label: string;
  /** Report line prefix (`<prefix> {row}`). */
  reportPrefix: string;
  /** Join the Spawned handler before emitting Idle, then both receipts before ACK settlement. */
  spawnReceiptsBeforeSettlement?: boolean;
  /** Capture only fixture marker identity for exact pre-cut parent attribution. */
  publicationMarkerOrigins?: boolean;
  /** Scalar task/cursor/frame and receipt ownership for strict mention proofs. */
  mentionOwnership?: boolean;
  /** Label every effect handler run `effect:<kind>`. */
  labelEffects?: boolean;
  /** Label every runtime signal handler run `signal:<type>`. */
  labelSignals?: boolean;
  /** Fixture observer after a real runtime signal handler completes. */
  afterSignal?: (signal: RuntimeSignal) => void | Promise<void>;
  /**
   * Also drain each scope runtime's runtime-lane effects (the runtime pass's
   * effect step) at every drain step.
   */
  runtimeEffects?: boolean;
  /** Drain durable removal work through the runtime scheduler service lane. */
  runtimeRemovals?: boolean;
  /** Handshake capabilities of every fake runtime (default: incarnation + delivery correlation). */
  capabilities?: readonly string[];
  /**
   * Register the background-refresh due jobs (memory graph refresh, provider
   * merge binding repair, CI reconcile…) that production runs and the test
   * environment leaves out.
   */
  backgroundRefresh?: boolean;
  /** The `SQL_BUDGETS` key pinning this configuration's empty sweep (default `idleSweep`). */
  idleSweepBudget?: string;
}

export interface CloseMarks {
  /** Cumulative buckets cut from the run start. */
  cumulative: Record<string, SqlMark>;
  /**
   * Request-path buckets cut from the run start, charged by attribution: only
   * statements of the request's own async path (`isRequestPathLabel`). Work the
   * request started post-commit or in the background stays in the cumulative
   * buckets even when it ran before the cut.
   */
  requestPath?: Record<string, SqlMark>;
  settledFrom: SqlMark;
  settled: SqlMark;
}

export interface CloseOptions {
  /** Keep a pre-boundary transaction tail reported separately, not in settled. */
  settledByTransactionOrigin?: boolean;
  /** Async operation scopes started before the boundary, including their later transactions. */
  settledPriorPhases?: readonly string[];
  record?: boolean;
  /**
   * Statements whose phase label is teardown: reported in `teardown` and
   * excluded from every other bucket except `total`.
   */
  teardown?: (label: string) => boolean;
  /** Skip the exactly-once SendInput check (a flow that pins a duplicate delivery). */
  inputs?: "once" | "skip";
  /** Extra reported buckets (slices of the run's trace), evaluated after the due drain. */
  extra?: () => Record<string, SqlSlice>;
}

/**
 * Phase labels of work a request starts but does not run on its own async path:
 * post-commit deliveries (`runAfterCommit`), effect handlers, runtime signal
 * handlers, due jobs and unscoped socket/timer work.
 */
export const AGENT_DATA_REMOVAL_LABEL = "service:agent-data-removal";

const BACKGROUND_LABEL = /^(delivery:|effect:|signal:|service:|due:|idle:|periodic:)/;

/** Whether a statement was issued by the request's own async path (auth through the response). */
export function isRequestPathLabel(label: string | undefined): boolean {
  return label !== undefined && label !== UNSCOPED_SQL_PHASE && !BACKGROUND_LABEL.test(label);
}

export function createSqlBudgetHarness(options: SqlBudgetHarnessOptions) {
  let env: PostgresTestEnv | undefined;
  let pool: Pool;
  let trace: Trace;
  let db: AppDb;
  let observer: AppDb;
  let server: Awaited<ReturnType<typeof startRuntimeWsTestServer>> | undefined;
  let disposeJobs: (() => void) | undefined;
  let catalog: Map<string, DueDescriptor>;
  const restoreHandlers: (() => void)[] = [];
  const catalogDriver = createCatalogDriver();
  /** Descriptor each registered job passed to `claimDueRows`, with its claim predicate. */
  const claimsByJob = new Map<string, { descriptor: DueDescriptor; predicate?: SQL }[]>();
  let capturingJob: string | null = null;
  const frames: RuntimeFrame[] = [];
  const ownershipFrames: SqlOwnedFrame[] = [];
  const receiptOwners: SqlReceiptOwner[] = [];
  const pendingSignals = new Map<string, { done: Promise<void>; resolve: () => void }>();
  const recycleExits = new Map<string, () => void>();
  const spawnReceipts = new Map<string, { commandId: string; done: Promise<void> }>();
  const spawnReceiptActions: {
    commandId: string;
    stage: "ack" | "spawn-completed" | "idle-emitted" | "receipts-completed" | "settlement-started";
  }[] = [];
  /** Resolves each waiter once that many Spawned receipts have completed. */
  const spawnCompletionWaiters: { count: number; resolve: () => void }[] = [];
  function recordSpawnReceiptAction(action: (typeof spawnReceiptActions)[number]): void {
    spawnReceiptActions.push(action);
    if (action.stage !== "spawn-completed") return;
    const completed = spawnReceiptActions.filter((a) => a.stage === "spawn-completed").length;
    for (const waiter of spawnCompletionWaiters.filter((w) => w.count <= completed)) {
      spawnCompletionWaiters.splice(spawnCompletionWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  }
  /** Resolves once `count` Spawned receipts (handler, commit and entity install) have completed. */
  function spawnsCompleted(count: number): Promise<void> {
    if (spawnReceiptActions.filter((a) => a.stage === "spawn-completed").length >= count)
      return Promise.resolve();
    return new Promise((resolve) => spawnCompletionWaiters.push({ count, resolve }));
  }
  /** Fixture gate an effect settlement awaits before its owner transaction opens. */
  let effectSettlementGate: ((effect: TaskEffectRow) => Promise<void> | undefined) | undefined;
  const activeRecycleStops = new Map<string, TaskEffectRow>();
  let recordingStartedAt = 0;
  const signalActions: ({
    signalId: string;
    type: string;
    stage: "emitted" | "completed";
    at: number;
  } & ReturnType<typeof runtimeOwnerWitness>)[] = [];
  const effectActions: ({
    effectId: string;
    kind: string;
    stage: "started" | "completed";
    at: number;
  } & ReturnType<typeof runtimeOwnerWitness>)[] = [];
  const claimActions: { label: string; ids: string[]; at: number }[] = [];

  const proxied = new WeakSet<object>();
  const consoleErrors: string[] = [];
  const measured: BaselineRow[] = [];
  /** Each registered job's poll on the empty database: what an idle poll costs. */
  const emptyPolls = new Map<
    string,
    {
      fingerprint: string[];
      steadyFingerprint?: string[];
      queries: SqlQuery[];
      checkouts: SqlCheckout[];
    }
  >();
  /** Every registered empty poll is measured once, including the exact parked CI lane. */
  const idleSweepPhases = () => [...emptyPolls];
  const state = {
    measuring: false,
    /** `browser` broadcasts handed to a replica transport while measuring. */
    browserBroadcasts: 0,
    /** Each measured `browser` broadcast: trace position and its publication group. */
    browserLog: [] as { mark: SqlMark; batch: PublicationBatch | undefined }[],
    /** Trace position when the procedure body (`runBrowserCommand`) is entered. */
    procedureEntry: null as SqlMark | null,
  };

  /* ── phase attribution ── */

  const deliveryOrigins = new Map<string, number>();
  function deliveryOrigin(phase: string): number | undefined {
    const parent = phase.split("/input-attempt:", 1)[0];
    return parent ? deliveryOrigins.get(parent) : undefined;
  }

  function installPhaseSpies(): void {
    if (options.spawnReceiptsBeforeSettlement) {
      const settle = effectSettlement.settleEffectOwnerMutation;
      vi.spyOn(effectSettlement, "settleEffectOwnerMutation").mockImplementation(
        async (root, effect, mutate) => {
          await effectSettlementGate?.(effect);
          const key = `${effect.agentId}:${effect.executionGeneration}:${effect.spawnIncarnationId}`;
          const receipt =
            effect.effectKind === "runtime_spawn" ? spawnReceipts.get(key) : undefined;
          if (receipt) {
            await receipt.done;
            recordSpawnReceiptAction({ commandId: receipt.commandId, stage: "settlement-started" });
            spawnReceipts.delete(key);
          }
          return settle(root, effect, mutate);
        },
      );
    }
    // The lane pumps queued jobs from its preceding job's continuation. Charge
    // direct passes to their requester, not to the job that happened to release
    // the lane (signal and spawn passes can finish in either order).
    const directDrain = drainLanes.runDirectDrain;
    vi.spyOn(drainLanes, "runDirectDrain").mockImplementation((agentId, run, opts) => {
      const phase = sqlPhaseLabel();
      return directDrain(agentId, () => inSqlPhase(phase, run, { absolute: true }), opts);
    });
    const retry = dbRetry.withLifecyclePolicyRetry;
    vi.spyOn(dbRetry, "withLifecyclePolicyRetry").mockImplementation(async (...args) => {
      if (currentSqlPhase() !== "pre-tx") return retry(...args);
      setSqlPhase("command tx");
      try {
        return await retry(...args);
      } finally {
        setSqlPhase("post-commit publish");
      }
    });
    const after = deferredDispatch.runAfterCommit;
    vi.spyOn(deferredDispatch, "runAfterCommit").mockImplementation((root, label, run) => {
      deliveryOrigins.set(`delivery:${label}`, performance.now());
      after(root, label, (db) =>
        inSqlPhase(`delivery:${label}`, () => run(db), { absolute: true }),
      );
    });
    const readTaskIngress = taskAccess.readTaskIngress;
    vi.spyOn(taskAccess, "readTaskIngress").mockImplementation((...args) => {
      state.procedureEntry ??= sqlMark(trace);
      if (currentSqlPhase() === "auth") setSqlPhase("pre-tx");
      return readTaskIngress(...args);
    });
    const browserCommand = commandOutcome.runBrowserCommand;
    vi.spyOn(commandOutcome, "runBrowserCommand").mockImplementation((...args) => {
      state.procedureEntry ??= sqlMark(trace);
      // Over HTTP the context is created inside the request; the body starts here.
      if (currentSqlPhase() === "auth") setSqlPhase("pre-tx");
      return browserCommand(...args);
    });
    // MCP: the bearer check and session resolution are the request's auth.
    const authenticate = mcpAuthRequest.authenticateMcpSession;
    vi.spyOn(mcpAuthRequest, "authenticateMcpSession").mockImplementation(async (request) => {
      const result = await inSqlPhase("auth", () => authenticate(request), { absolute: true });
      state.procedureEntry ??= sqlMark(trace);
      return result;
    });
    const publish = eventPublisher.publishInsertedTaskEvent;
    vi.spyOn(eventPublisher, "publishInsertedTaskEvent").mockImplementation((...args) =>
      inSqlPhase("publish", () => publish(...args)),
    );
    const publishUi = eventPublisher.publishInsertedTaskEventToUi;
    vi.spyOn(eventPublisher, "publishInsertedTaskEventToUi").mockImplementation((...args) =>
      inSqlPhase("publish", () => publishUi(...args)),
    );
    const error = console.error.bind(console);
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      const head = typeof args[0] === "string" ? args[0] : "";
      if (state.measuring && /\[background\]|\[post-commit publish\]/.test(head))
        consoleErrors.push(args.map(String).join(" "));
      error(...args);
    });
    if (options.labelEffects) {
      const handlers = EFFECT_HANDLERS as Record<string, (...args: never[]) => unknown>;
      for (const [kind, handler] of Object.entries(handlers)) {
        handlers[kind] = (...args: never[]) => {
          const effect = args[0] as TaskEffectRow | undefined;
          if (
            kind === "runtime_stop" &&
            effect &&
            typeof effect.payload === "object" &&
            effect.payload !== null &&
            "validatorRecycleToken" in effect.payload &&
            typeof effect.payload.validatorRecycleToken === "string"
          )
            activeRecycleStops.set(effect.id, effect);
          effectActions.push({
            ...runtimeOwnerWitness(effect ?? {}),
            effectId: effect?.id ?? "unidentified",
            kind,
            stage: "started",
            at: performance.now(),
          });
          return inSqlPhase(
            effectLabel(kind, effect?.payload),
            () =>
              Promise.resolve(handler(...args)).finally(() => {
                activeRecycleStops.delete(effect?.id ?? "");
                effectActions.push({
                  ...runtimeOwnerWitness(effect ?? {}),
                  effectId: effect?.id ?? "unidentified",
                  kind,
                  stage: "completed",
                  at: performance.now(),
                });
                const exit = recycleExits.get(effect?.id ?? "");
                if (exit) {
                  recycleExits.delete(effect?.id ?? "");
                  exit();
                }
              }),
            { absolute: true },
          );
        };
        restoreHandlers.push(() => {
          handlers[kind] = handler;
        });
      }
    }
  }

  /** Mark the procedure body entry for an entry point that is not `runBrowserCommand`. */
  function markProcedureEntry(): void {
    state.procedureEntry ??= sqlMark(trace);
  }

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: options.label, schema: { kind: "app" } });
    pool = env.pool(20);
    // Statements issued inside a committed publication group are tagged.
    trace = instrumentPostgresPool(pool, {
      label: sqlPhaseLabel,
      captureParameters: (query): boolean | readonly number[] => {
        if (query.startsWith("SELECT ") && query.includes(" AS idle_probe_job, EXISTS("))
          return [...query.matchAll(/SELECT \$(\d+)::text AS idle_probe_job, EXISTS\(/g)].map(
            ([, parameter]) => Number(parameter) - 1,
          );
        if (
          options.runtimeRemovals &&
          query.startsWith('select "id" from "agent_data_removals" where') &&
          query.endsWith("for update")
        )
          return [2];
        if (!options.publicationMarkerOrigins) return false;
        if (/^(?:insert into|delete from) "replica_publication_recoveries"/i.test(query))
          return true;
        if (!options.mentionOwnership) return false;
        if (query.startsWith('insert into "runtime_signal_receipts"')) return [0, 1, 2, 4, 5, 6, 7];
        if (query.includes("WITH card_input (ordinal, project_id, task_id")) return [0, 1, 2];
        if (
          (query.startsWith('select "tasks"."id"') && query.includes("project_loop_revisions")) ||
          query.startsWith("select task_states.phase <> 'closed' AND EXISTS") ||
          (query.startsWith('select "id", "project_id", "card_change_seq"') &&
            query.includes('from "tasks"'))
        ) {
          const taskBinding = [...query.matchAll(/where "tasks"\."id" (?:= |in \()\$(\d+)/g)].at(
            -1,
          );
          return taskBinding ? [Number(taskBinding[1]) - 1] : false;
        }
        return false;
      },
      ...(options.publicationMarkerOrigins
        ? {
            ...(options.mentionOwnership
              ? {
                  captureFixtureOwnership: (query: SqlQuery, rows: readonly unknown[]) => {
                    if (query.sql.includes("WITH card_input (ordinal, project_id, task_id"))
                      return deferredCardResultOwnership(query, rows);
                    if (rows.length !== 1 || !Array.isArray(rows[0])) return undefined;
                    const row: unknown[] = rows[0];
                    const integer = (value: unknown) =>
                      typeof value === "number" && Number.isSafeInteger(value)
                        ? value
                        : typeof value === "string" &&
                            /^\d+$/.test(value) &&
                            Number.isSafeInteger(Number(value))
                          ? Number(value)
                          : undefined;
                    const owner = (taskId: unknown, projectId: unknown, version: unknown) => {
                      const cursor = integer(version);
                      return typeof taskId === "string" &&
                        typeof projectId === "string" &&
                        cursor !== undefined
                        ? { taskId, projectId, version: cursor }
                        : undefined;
                    };
                    if (query.sql.startsWith('select "id", "project_id", "card_change_seq"'))
                      return owner(row[0], row[1], row[2]);
                    if (
                      query.sql.startsWith('select "tasks"."id"') &&
                      query.sql.includes("project_loop_revisions")
                    )
                      return owner(
                        row[0],
                        row[1],
                        row[
                          Object.keys(completeTaskEntityRecomputeSelect).indexOf("entityVersion")
                        ],
                      );
                    if (query.sql.startsWith("select task_states.phase <> 'closed' AND EXISTS"))
                      return typeof row[1] === "string" ? { taskId: row[1] } : undefined;
                    return undefined;
                  },
                }
              : {}),
          }
        : {}),
      latencyMs: Number(process.env.UNC_SQL_BUDGET_EXTRA_LATENCY_MS ?? 0),
      tag: () => (currentPublicationBatch() ? PUBLICATION_TAG : undefined),
    });
    db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    observer = drizzle({ client: env.pool(2), relations: appRelations });
    setTestDb(db);
    ensureRoutingProviders();
    resetRuntimeConnectionsForTests();
    process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
    process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
    installPhaseSpies();
    catalog = await dueCatalog(options.backgroundRefresh === true);
    server = await startRuntimeWsTestServer({
      observeSignal: (_signal, ctx) => {
        const socket = ctx.ws;
        if (proxied.has(socket)) return;
        proxied.add(socket);
        socket.send = new Proxy(socket.send.bind(socket), {
          apply(target, receiver, args) {
            const data = args[0] as unknown;
            if (typeof data === "string") {
              const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(data));
              if (parsed.success) {
                const command = parsed.data.command as Record<string, unknown> & {
                  type: string;
                };
                const str = (key: string) => {
                  const value = command[key];
                  return typeof value === "string" || typeof value === "number"
                    ? String(value)
                    : undefined;
                };
                frames.push({
                  sqlPhase: currentSqlPhase(),
                  sentAt: performance.now(),
                  mark: sqlMark(trace),
                  type: command.type,
                  agentId: str("agentId"),
                  deliveryAttemptId: str("deliveryAttemptId"),
                  triggeringEventId: str("triggeringEventId"),
                  command,
                });
              }
            }
            Reflect.apply(target, receiver, args);
            return undefined;
          },
        });
      },
      afterSignal: async (signal, ctx) => {
        await options.afterSignal?.(signal);
        const pending = pendingSignals.get(ctx.signalId);
        if (pending) {
          signalActions.push({
            ...runtimeOwnerWitness(signal),
            signalId: ctx.signalId,
            type: signal.type,
            stage: "completed",
            at: performance.now(),
          });
          pendingSignals.delete(ctx.signalId);
          pending.resolve();
        }
      },
      ...(options.labelSignals
        ? {
            wrapSignal: <T>(signal: { type: string }, run: () => Promise<T>) =>
              inSqlPhase(`signal:${signal.type}`, run, { absolute: true }),
          }
        : {}),
      upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer, observeSocketWork) =>
        tryHandleUiUpgrade(req, socket, head, observeSocketWork) ||
        tryHandleUserUpgrade(req, socket, head),
    });
    disposeJobs = registerSchedulerDueWorkJobs(db, {
      includeBackgroundRefresh: options.backgroundRefresh === true,
    });
    const effectClaims = await import("@/server/task-state/effects/claim");
    const claimEffects = effectClaims.claimEffects;
    const effectClaimSpy = vi
      .spyOn(effectClaims, "claimEffects")
      .mockImplementation((connection, claimOptions) =>
        catalogDriver.claim(() => claimEffects(connection, claimOptions)),
      );
    restoreHandlers.push(() => {
      effectClaimSpy.mockRestore();
    });
    const claim = dueWork.claimDueRows;
    vi.spyOn(dueWork, "claimDueRows").mockImplementation(
      (
        connection: Parameters<typeof claim>[0],
        source: dueWork.ClaimDueRowsOptions<PgTable> | dueWork.DueClaim,
        poll?: dueWork.DueClaimPollOptions,
      ) => {
        const descriptor = source instanceof dueWork.DueClaim ? source.definition : source;
        if (capturingJob !== null) {
          const part = descriptor.extraPredicate;
          const variant = source instanceof dueWork.DueClaim ? source.definition.variant?.() : "";
          const list = claimsByJob.get(capturingJob) ?? [];
          list.push({
            descriptor,
            predicate: typeof part === "function" ? part(poll?.now, variant ?? "") : part,
          });
          claimsByJob.set(capturingJob, list);
        }
        const label = sqlPhaseLabel();
        const claimed =
          source instanceof dueWork.DueClaim
            ? claim(connection, source, must(poll, "due claim poll"))
            : claim(connection, source);
        return claimed.then((rows) => {
          const idKey = Object.entries(getColumns(descriptor.table)).find(
            ([, column]) => column === descriptor.idColumn,
          )?.[0];
          if (rows.length)
            claimActions.push({
              label,
              at: performance.now(),
              ids: rows.map((row) => (idKey ? String(row[idKey]) : "unidentified")),
            });
          return rows;
        });
      },
    );
    // One batch per job on the empty database records which queue each job
    // claims and the statements of its empty poll.
    trace.start();
    for (const name of dueWork.registeredDueWorkJobs()) {
      capturingJob = name;
      try {
        // An explicit clock, as `drainDue` passes one, so the polls compare statement
        // for statement. The epoch keeps rows a job upserts with a database-clock
        // deadline (the storage-maintenance singleton) from being claimed here.
        await inSqlPhase(`empty:${name}`, () =>
          dueWork.runDueWorkJobBatch(db, name, { now: new Date(0) }),
        );
      } finally {
        capturingJob = null;
      }
      const poll = trace.queries.filter((q) => q.label === `empty:${name}`);
      emptyPolls.set(name, {
        fingerprint: poll.map((q) => normalizeSql(q.sql)),
        queries: poll,
        checkouts: trace.checkouts.filter((c) => c.label === `empty:${name}`),
      });
      if (name === "integration-inbox-delivery") {
        // The exhausted-delivery sweep runs at most once per poll interval, so an
        // idle poll is either the full empty poll or its claim prefix alone.
        const label = `empty-steady:${name}`;
        const result = await inSqlPhase(label, () =>
          dueWork.runDueWorkJobBatch(db, name, { now: new Date(0) }),
        );
        expect(result.claimed).toBe(0);
        const steady = trace.queries.filter((q) => q.label === label);
        expect(steady.length).toBeGreaterThan(0);
        expect(steady.length).toBeLessThan(poll.length);
        expect(steady.map((q) => normalizeSql(q.sql))).toEqual(
          poll.slice(0, steady.length).map((q) => normalizeSql(q.sql)),
        );
        expect(steady.some((q) => q.kind === "statement" && (q.rowCount ?? 0) > 0)).toBe(false);
        must(emptyPolls.get(name), `empty poll of ${name}`).steadyFingerprint = steady.map((q) =>
          normalizeSql(q.sql),
        );
      }
      if (FORGE_LANES.some((lane) => name === `forge-pinned-${lane}`)) {
        const label = `empty-steady:${name}`;
        const result = await inSqlPhase(label, () =>
          dueWork.runDueWorkJobBatch(db, name, { now: new Date(0) }),
        );
        expect(result.claimed).toBe(0);
        const steady = trace.queries.filter((q) => q.label === label);
        expect(steady.map((q) => normalizeSql(q.sql))).toEqual(
          poll.map((q) => normalizeSql(q.sql)),
        );
        expect(poll.map((q) => q.kind)).toEqual(["statement"]);
        expect(poll[0]?.rowCount).toBe(0);
        expect(trace.checkouts.filter((c) => c.label === label)).toHaveLength(1);
      }
    }
    // Model the runner's steady idle cadence separately from an explicit batch.
    // Fresh per-job sweep gates include periodic checks even on a fast test machine.
    disposeJobs = registerSchedulerDueWorkJobs(db, {
      includeBackgroundRefresh: options.backgroundRefresh === true,
    });
    const backoffMark = sqlMark(trace);
    const turnLabel = "backoff:idle-probe-turn";
    const turn = await inSqlPhase(turnLabel, () =>
      dueWork.idleDueWorkTurnForTests(db, new Date(0), (name, poll) =>
        inSqlPhase(`backoff:${name}`, poll, { absolute: true }),
      ),
    );
    for (const name of dueWork.registeredDueWorkJobs()) {
      const worked = turn.worked.has(name)
        ? turn.worked.get(name)
        : await inSqlPhase(`backoff:${name}`, () =>
            dueWork.idleDueWorkPollForTests(db, name, new Date(0)),
          );
      expect(worked, `empty scheduled poll of ${name}`).toBe(false);
    }
    const { queries: probed, checkouts } = sqlSlice(trace, backoffMark);
    const bundled = probed.filter((q) => q.label === turnLabel);
    expect(bundled.map((q) => q.kind)).toEqual(["statement"]);
    expect(checkouts.filter((checkout) => checkout.label === turnLabel)).toHaveLength(1);
    const bundle = must(bundled[0], "physical idle probe turn");
    const armNames = [
      ...bundle.sql.matchAll(/SELECT \$(\d+)::text AS idle_probe_job, EXISTS\(/g),
    ].map(([, parameter]) => bundle.parameters?.[Number(parameter) - 1]);
    expect(armNames).toHaveLength(16);
    expect(armNames.toSorted()).toEqual([...turn.worked.keys()].toSorted());
    expect(bundle.rowCount).toBe(16);
    expect(turn.verdicts).toEqual(new Map([...turn.worked.keys()].map((name) => [name, false])));
    for (const name of [
      "external-failure-unblock-sweep",
      "git-push-deadline",
      "integration-outbox-reconcile",
      "remote-hook-cleanup",
      "result-input-invalidation",
      "slack-canvas-binding-work",
      "slack-canvas-import",
      "slack-canvas-pull",
      "web-push",
      ...FORGE_LANES.map((lane) => `forge-pinned-${lane}`),
      "integration-inbox-delivery",
      "integration-outbox-dispatch",
      "memory-graph-refresh",
      "null-runtime-stranded-repair",
      "webhook-delivery-recovery",
      "released-result-publication-repair",
      "released-document-cleanup",
      "poll-guardrail-history-retention",
      "integration-inbox-retention",
    ]) {
      const idle = probed.filter((q) => q.label === `backoff:${name}`);
      if (turn.worked.has(name)) {
        expect(armNames, name).toContain(name);
        expect(turn.verdicts.get(name), name).toBe(false);
      } else if (dueWork.registeredDueWorkJobs().includes(name)) {
        expect(idle.length, name).toBeGreaterThan(0);
      }
      expect(
        idle.filter((q) => q.kind === "begin"),
        name,
      ).toEqual([]);
    }
    const reseal = probed.filter((q) => q.label === "backoff:account-key-reseal");
    expect(reseal).toHaveLength(1);
    expect(reseal[0]?.sql).toContain("AS due_candidate LIMIT 1");
    const sweep = probed;
    const connections = checkouts;
    console.info("BACKED_OFF_SWEEP", options.label, sqlCounts(sweep, connections));
    assertSqlBudget(
      "steady scheduled idle sweep",
      sweep,
      options.backgroundRefresh
        ? SQL_BUDGETS.backedOffSweepBackgroundRefresh
        : SQL_BUDGETS.backedOffSweep,
      connections,
    );
    trace.stop();
    for (const job of Object.keys(PRIVATE_DESCRIPTORS))
      for (const [index, captured] of (claimsByJob.get(job) ?? []).entries())
        catalog.set(`${job}#${String(index)}`, captured.descriptor);
    await assertPostWakeIdleSweep(env, options.backgroundRefresh === true, {
      queries: probed,
      checkouts,
    });
    disposeJobs = registerSchedulerDueWorkJobs(db, {
      includeBackgroundRefresh: options.backgroundRefresh === true,
    });
  }, 180_000);

  afterAll(async () => {
    disposeJobs?.();
    for (const restore of restoreHandlers.splice(0)) restore();
    vi.restoreAllMocks();
    try {
      await server?.close();
    } finally {
      resetRuntimeConnectionsForTests();
      setTestDb(null);
      await env?.destroy();
    }
    const out = process.env.UNC_SQL_BUDGET_BASELINE;
    if (out && measured.length) {
      // Runs accumulate in a sidecar so the table reports min–max over repeated invocations.
      const rows = accumulateSqlBudgetRuns<BaselineRow>(`${out}.runs.jsonl`, measured);
      // Each harness configuration registers its own jobs, so each keeps its own sweep.
      const sweepsFile = `${out}.sweeps.json`;
      const sweeps = existsSync(sweepsFile)
        ? (JSON.parse(readFileSync(sweepsFile, "utf8")) as Record<string, SweepRow[]>)
        : {};
      sweeps[
        `${options.label}${options.backgroundRefresh ? ", background refresh" : ""} (\`SQL_BUDGETS.${options.idleSweepBudget ?? "idleSweep"}\`)`
      ] = idleSweepPhases().map(([job, poll]) => ({
        job,
        statements: sqlCounts(poll.queries).statements,
        transactions: sqlCounts(poll.queries).transactions,
        checkouts: poll.checkouts.length,
      }));
      writeFileSync(sweepsFile, JSON.stringify(sweeps));
      writeSqlBudgetSection(out, "chat", baselineMarkdown(rows, sweeps));
    }
  });

  /* ── settle and closed accounting ── */

  async function waitForRuntimeSignals(): Promise<void> {
    while (pendingSignals.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([...pendingSignals.values()].map((p) => p.done)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new Error(`unfinished runtime signals: ${[...pendingSignals.keys()].join(",")}`),
              );
            }, 10000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      await must(server, "runtime server").settle();
      await flushBackgroundWork();
    }
  }

  async function settle(sockets: WebSocket[]): Promise<void> {
    let before = trace.queries.length;
    for (let round = 0; round < 50; round++) {
      before = trace.queries.length;
      await must(server, "runtime server").settle();
      for (const ws of sockets) await socketCheckpoint(ws);
      await drainTaskTelemetryPublications();
      await flushBackgroundWork();
      if (trace.queries.length === before) return;
    }
    throw new Error(
      `settle did not quiesce in 50 rounds\n${formatSqlReport("last round", trace.queries.slice(before))}`,
    );
  }

  /** Run live staged observations outside budget capture and without a catalog batch. */
  async function observeStagedDelivery<T>(
    body: Parameters<typeof withStagedDeliveryRunner<T>>[1],
  ): Promise<T> {
    disposeJobs?.();
    try {
      return await withStagedDeliveryRunner(must(env, "PostgreSQL environment"), body);
    } finally {
      disposeJobs = registerSchedulerDueWorkJobs(db, {
        includeBackgroundRefresh: options.backgroundRefresh === true,
      });
    }
  }

  /**
   * A row is demand only if some job's claim can admit it: a descriptor claimed
   * with a predicate (e.g. `null-runtime-stranded-repair` → `runtime_id IS NULL`)
   * leaves predicate-excluded values to the job that owns them.
   */
  function claimPredicate(d: DueDescriptor): SQL | undefined {
    const uses = [...claimsByJob.values()].flat().filter((c) => sameQueue(c.descriptor, d));
    if (uses.length === 0 || uses.some((c) => !c.predicate)) return undefined;
    return or(...uses.map((c) => must(c.predicate, "claim predicate")));
  }

  /** Claimable now: the drain clock stays at database time. */
  const NOW = new Date(0);
  const iso = (d: Date | null | undefined) => d?.toISOString() ?? "-";
  const latest = (...dates: (Date | null | undefined)[]) =>
    new Date(Math.max(...dates.map((d) => d?.getTime() ?? 0)));
  const earliest = (...dates: (Date | null | undefined)[]) => {
    const times = dates.flatMap((d) => (d ? [d.getTime()] : []));
    return times.length ? new Date(Math.min(...times)) : null;
  };

  interface SpecialQueue {
    name: string;
    /** Open rows with the time their owning job can next take them (null: never by itself). */
    read: () => Promise<{ id: string; deadline: Date | null; detail: string }[]>;
  }

  /** Durable queues of the jobs in `SPECIAL_DUE_JOBS`, read by their real columns. */
  const specialQueues: SpecialQueue[] = [
    {
      name: "runtimes.expired_connection",
      read: async () =>
        (await claimExpiredRuntimeConnections(observer, { limit: 100_000 })).map((item) => ({
          id: item.runtimeId,
          deadline: new Date(0),
          detail: item.connectionId,
        })),
    },
    {
      name: "agents.pat_host_retirement",
      read: async () =>
        (await createPatHostRetirementJob(observer).claim(observer, { limit: 100_000 })).map(
          (row) => ({ id: String(row.agentId), deadline: new Date(0), detail: row.taskId }),
        ),
    },

    {
      name: "external_failure_blocked_work",
      read: async () =>
        (
          await observer
            .select()
            .from(externalFailureBlockedWork)
            .where(isNotNull(externalFailureBlockedWork.unblockPendingAt))
        ).map((row) => ({
          id: `${row.causeId}:${row.workKind}:${row.workId}`,
          deadline: row.unblockPendingAt,
          detail: `episode=${String(row.unblockEpisode)}`,
        })),
    },
    {
      name: "task_effects",
      read: async () =>
        (
          await observer
            .select()
            .from(taskEffects)
            .where(inArray(taskEffects.state, ["pending", "leased", "ambiguous"]))
        ).map((e) => ({
          id: e.id,
          deadline:
            e.state === "pending" ? e.availableAt : e.state === "leased" ? e.leaseExpiresAt : null,
          detail: `${e.effectKind} ${e.state} available=${iso(e.availableAt)} lease=${iso(e.leaseExpiresAt)}`,
        })),
    },
    {
      name: "integration_delivery_failures",
      read: async () =>
        (
          await observer
            .select()
            .from(integrationDeliveryFailures)
            .where(isNull(integrationDeliveryFailures.processedAt))
        ).map((row) => ({
          id: row.outboxId,
          deadline: NOW,
          detail: `${row.class} ${row.errorCode}`,
        })),
    },
    {
      name: "integration_outbox",
      read: async () =>
        (
          await observer
            .select()
            .from(integrationOutbox)
            .where(
              or(
                and(eq(integrationOutbox.status, "pending"), isNotNull(integrationOutbox.dueAt)),
                and(
                  inArray(integrationOutbox.status, ["pending", "sending"]),
                  isNotNull(integrationOutbox.claimExpiresAt),
                ),
                and(
                  eq(integrationOutbox.status, "unconfirmed"),
                  sql`${integrationOutbox.resolution} IS DISTINCT FROM 'dismissed'`,
                  or(
                    isNotNull(integrationOutbox.reconcileDueAt),
                    isNotNull(integrationOutbox.reconcileClaimExpiresAt),
                  ),
                ),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline:
            row.status === "unconfirmed"
              ? (row.reconcileClaimExpiresAt ?? latest(row.reconcileDueAt, row.reconcileRetryAfter))
              : (row.claimExpiresAt ?? latest(row.dueAt, row.retryAfter)),
          detail: `${row.op} ${row.status} due=${iso(row.dueAt)} claim=${iso(row.claimExpiresAt)} reconcile=${iso(row.reconcileDueAt)} reconcileClaim=${iso(row.reconcileClaimExpiresAt)}`,
        })),
    },
    {
      name: "task_handoffs",
      read: async () =>
        (
          await observer
            .select()
            .from(taskHandoffs)
            .where(
              or(
                isNotNull(taskHandoffs.noticeDueAt),
                isNotNull(taskHandoffs.coordinatorNextAttemptAt),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline: earliest(row.noticeDueAt, row.coordinatorNextAttemptAt),
          detail: `notice=${iso(row.noticeDueAt)} return=${iso(row.coordinatorNextAttemptAt)}`,
        })),
    },
    {
      name: "replica_publication_recoveries",
      read: async () =>
        (await observer.select().from(replicaPublicationRecoveries)).map((row) => ({
          id: row.id,
          deadline: row.deadline,
          detail: "publication recovery marker",
        })),
    },
    {
      name: "pending_input_cancellations",
      read: async () =>
        (
          await observer
            .select({ id: pendingInputCancellations.id })
            .from(pendingInputCancellations)
            .where(
              sql`NOT EXISTS (SELECT 1 FROM ${runtimes} r WHERE r.id = ${pendingInputCancellations.runtimeId})`,
            )
        ).map((row) => ({ id: row.id, deadline: NOW, detail: "orphaned cancellation" })),
    },
    {
      name: "pending_agent_inputs.closed_task_orphans",
      read: async () =>
        (
          await observer
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(closedTaskOrphanSql)
        ).map((row) => ({ id: row.id, deadline: NOW, detail: "closed-task orphan input" })),
    },
    {
      name: "result_attempts.released_publication",
      read: async () =>
        (
          await observer
            .select({ id: resultAttempts.id })
            .from(resultAttempts)
            .where(releasedResultPublicationSql)
        ).map((row) => ({ id: row.id, deadline: NOW, detail: "released unpublished Result" })),
    },
    {
      name: "tasks.routed_start",
      read: async () =>
        (
          await observer
            .select({ id: tasks.id, requestedAt: tasks.autoStartRequestedAt })
            .from(tasks)
            .where(isNotNull(tasks.autoStartRequestedAt))
        ).map((row) => ({
          id: row.id,
          deadline: row.requestedAt === null ? null : new Date(row.requestedAt.getTime() + 10_000),
          detail: "routed auto-start marker",
        })),
    },
    {
      name: "user_notifications.push",
      read: async () =>
        (
          await observer
            .select()
            .from(userNotifications)
            .where(
              and(
                isNotNull(userNotifications.pushDueAt),
                isNull(userNotifications.pushRetryGaveUpAt),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline: row.pushClaimToken
            ? row.pushClaimedUntil
            : latest(row.pushDueAt, row.pushRetryNotBefore),
          detail: `push due=${iso(row.pushDueAt)} notBefore=${iso(row.pushRetryNotBefore)} claimed=${iso(row.pushClaimedUntil)}`,
        })),
    },
    {
      name: "result_input_invalidation_intents",
      read: async () =>
        (
          await observer
            .select()
            .from(resultInputInvalidationIntents)
            .where(isNull(resultInputInvalidationIntents.consumedAt))
        ).map((row) => ({
          id: row.id,
          deadline: row.claimToken ? latest(row.availableAt, row.claimUntil) : row.availableAt,
          detail: `available=${iso(row.availableAt)} claimUntil=${iso(row.claimUntil)}`,
        })),
    },
    {
      name: "git_push_requests",
      read: async () =>
        (
          await observer
            .select()
            .from(gitPushRequests)
            .where(
              and(
                inArray(gitPushRequests.state, [...ACTIVE_GIT_PUSH_STATES]),
                isNotNull(gitPushRequests.deadlineAt),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline: row.deadlineClaimToken
            ? latest(row.deadlineAt, row.deadlineClaimUntil)
            : row.deadlineAt,
          detail: `${row.state} deadline=${iso(row.deadlineAt)}`,
        })),
    },
    {
      name: "integration_oauth_tokens.refresh",
      read: async () =>
        (
          await observer
            .select()
            .from(integrationOauthTokens)
            .where(
              and(
                eq(integrationOauthTokens.provider, "mcp"),
                isNotNull(integrationOauthTokens.refreshLeaseId),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline: row.refreshLeaseUntil,
          detail: `refresh lease until=${iso(row.refreshLeaseUntil)}`,
        })),
    },
    {
      name: "project_subscriptions.schedule",
      read: async () =>
        (
          await observer
            .select()
            .from(projectSubscriptions)
            .where(
              and(
                eq(projectSubscriptions.provider, "schedule"),
                eq(projectSubscriptions.enabled, true),
                isNotNull(projectSubscriptions.nextFireAt),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline: row.nextFireAt,
          detail: `schedule next=${iso(row.nextFireAt)}`,
        })),
    },
    {
      name: "integration_status_refreshes",
      read: async () =>
        (await observer.select().from(integrationStatusRefreshes)).map((row) => ({
          id: row.taskId,
          deadline: NOW,
          detail: `status refresh ${iso(row.updatedAt)}`,
        })),
    },
    {
      name: "integration_channel_rebinds",
      read: async () =>
        (await observer.select().from(integrationChannelRebinds)).map((row) => ({
          id: row.bindingId,
          deadline: NOW,
          detail: `rebind ${String(row.bindingRevision)}/${String(row.accessRevision)}`,
        })),
    },
    {
      name: "webhook_deliveries.claimed",
      read: async () =>
        (
          await observer
            .select()
            .from(webhookDeliveries)
            .where(eq(webhookDeliveries.status, "claimed"))
        ).map((row) => ({
          id: row.id,
          deadline: row.leaseUntil,
          detail: `claimed lease=${iso(row.leaseUntil)}`,
        })),
    },
    {
      name: "integration_change_events.forge",
      read: async () =>
        (
          await observer
            .select({ id: integrationChangeEvents.id })
            .from(integrationChangeEvents)
            .where(
              and(
                inArray(integrationChangeEvents.provider, ["github_app", "gitlab_bot", "git_pat"]),
                isNull(integrationChangeEvents.consumedAt),
              ),
            )
        ).map(({ id }) => ({
          id: String(id),
          deadline: NOW,
          detail: "unconsumed Forge integration change",
        })),
    },
    ...FORGE_LANES.map((lane) => ({
      name: `forge-pinned-${lane}`,
      read: async () =>
        (await observer.execute<{ id: string; action: string | null }>(discover(lane))).rows
          .filter((row) => row.action !== null)
          .map(({ id }) => ({ id, deadline: NOW, detail: `actionable Forge lane ${lane}` })),
    })),
    {
      name: "integration_loop_seed_demands.remote",
      read: async () => {
        const due: Awaited<ReturnType<SpecialQueue["read"]>> = [];
        for (const provider of ["github", "gitlab"] as const) {
          let cursor: string | undefined;
          do {
            // The registered lane discovers attached, activated owners whose
            // catalog versions or durable demands need publication and whose
            // retry pause has elapsed. Its claim fence is transaction-local.
            const page = await listRemoteForgeSeedTargets(observer, provider, {
              cursor,
              limit: 500,
            });
            for (const target of page.targets) {
              const { remoteId } = must(target.remoteAuthority, "Forge seed authority").anchor;
              due.push({
                id: remoteId,
                deadline: NOW,
                detail: `${provider} ${target.connection.connectionKey}`,
              });
            }
            cursor = page.nextCursor ?? undefined;
          } while (cursor !== undefined);
        }
        return due;
      },
    },
    {
      name: "project_hook_cleanups.remote",
      read: async () =>
        (
          await observer
            .select()
            .from(projectHookCleanups)
            .innerJoin(projectGitRemotes, eq(projectGitRemotes.id, projectHookCleanups.remoteId))
            .where(
              and(
                inArray(projectGitRemotes.state, ["attached", "retiring"]),
                isNull(projectHookCleanups.completedAt),
                isNull(projectHookCleanups.retryGaveUpAt),
                isNull(projectHookCleanups.deletionRequestId),
                sql`${projectHookCleanups.retryLastError} IS DISTINCT FROM 'deletion_dispatch_unknown'`,
              ),
            )
        ).map(({ project_hook_cleanups: row }) => ({
          id: row.id,
          deadline: row.claimToken ? row.claimUntil : latest(row.dueAt, row.retryNotBefore),
          detail: "exact hook cleanup",
        })),
    },
    {
      name: "project_hook_reconciles.remote",
      read: async () =>
        (
          await observer
            .select()
            .from(projectHookReconciles)
            .where(isNotNull(projectHookReconciles.remoteId))
        ).map((row) => ({
          id: row.remoteId ?? row.projectId,
          deadline: row.claimToken ? row.claimUntil : latest(row.dueAt, row.retryNotBefore),
          detail: "exact hook reconciliation",
        })),
    },
    {
      name: "project_webhook_registrations.remote",
      read: async () =>
        (
          await observer
            .select()
            .from(projectWebhookRegistrations)
            .where(isNotNull(projectWebhookRegistrations.remoteId))
        ).map((row) => ({
          id: row.id,
          deadline: row.providerDispatchLeaseUntil,
          detail: "hook registration journal lease",
        })),
    },
    {
      name: "project_hook_cleanups.expiry",
      read: async () =>
        (
          await observer
            .select()
            .from(projectHookCleanups)
            .where(
              and(
                isNotNull(projectHookCleanups.remoteId),
                isNotNull(projectHookCleanups.completedAt),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline: null,
          detail: `retained completed cleanup ${iso(row.completedAt)}`,
        })),
    },
    {
      name: "account_integrations.app_permissions",
      read: async () =>
        (
          await observer
            .select({
              id: accountIntegrations.id,
              settled: githubAppInstallationReconciles.updatedAt,
            })
            .from(accountIntegrations)
            .leftJoin(
              githubAppInstallationReconciles,
              eq(githubAppInstallationReconciles.installationId, accountIntegrations.externalId),
            )
            .where(
              and(
                eq(accountIntegrations.provider, "github_app"),
                isNull(accountIntegrations.disabledAt),
              ),
            )
        ).map((row) => ({
          id: row.id,
          deadline: null,
          detail: `periodic App permission refresh (installation settled ${iso(row.settled)})`,
        })),
    },
  ];

  async function demand(): Promise<DemandItem[]> {
    const items: DemandItem[] = [];
    for (const [name, d] of catalog) {
      const nonNull = [
        d.dueColumn,
        d.claimUntilColumn,
        ...(d.retryNotBeforeColumn ? [d.retryNotBeforeColumn] : []),
      ];
      const predicate = claimPredicate(d);
      const rows = (await observer
        .select({
          id: d.idColumn,
          due: d.dueColumn,
          until: d.claimUntilColumn,
          ...(d.retryNotBeforeColumn ? { notBefore: d.retryNotBeforeColumn } : {}),
        })
        .from(d.table)
        .where(and(or(...nonNull.map((c) => isNotNull(c))), predicate))) as {
        id: string | number;
        due: Date | null;
        until: Date | null;
        notBefore?: Date | null;
      }[];
      for (const row of rows) {
        const deadline =
          row.due !== null
            ? new Date(Math.max(row.due.getTime(), row.notBefore?.getTime() ?? 0))
            : (row.until ?? row.notBefore ?? null);
        const detail = `due=${row.due?.toISOString() ?? "-"} notBefore=${row.notBefore?.toISOString() ?? "-"} claimUntil=${row.until?.toISOString() ?? "-"}`;
        items.push({
          key: `${name}:${String(row.id)}:${detail}`,
          descriptor: name,
          id: String(row.id),
          deadline,
          detail,
        });
      }
    }
    for (const queue of specialQueues)
      for (const row of await queue.read())
        items.push({
          key: `${queue.name}:${row.id}:${row.detail}`,
          descriptor: queue.name,
          id: row.id,
          deadline: row.deadline,
          detail: row.detail,
        });
    return items;
  }

  /** Pending inputs of the scope's tasks. */
  async function scopeInputs(scope: RunScope) {
    return observer
      .select()
      .from(pendingAgentInputs)
      .where(inArray(pendingAgentInputs.taskId, scope.taskIds));
  }

  /** SendInput frames carrying a pending input's current attempt to its target agent. */
  const framesFor = (row: typeof pendingAgentInputs.$inferSelect) =>
    frames.filter(
      (s) =>
        s.type === "SendInput" &&
        row.deliveryAttemptId !== null &&
        s.deliveryAttemptId === row.deliveryAttemptId &&
        s.agentId === String(row.targetAgentId),
    );

  /** Unclaimed inputs, and claimed ones not handed to their target by an observed SendInput. */
  async function inputObligations(scope: RunScope): Promise<DemandItem[]> {
    const rows = await scopeInputs(scope);
    return rows
      .filter((row) => framesFor(row).length === 0)
      .map((row) => ({
        key: `pending_agent_inputs:${row.id}`,
        descriptor: "pending_agent_inputs",
        id: row.id,
        deadline: null,
        detail: `${row.kind} target=${String(row.targetAgentId)} attempt=${row.deliveryAttemptId ?? "-"}`,
      }));
  }

  async function dbNow(): Promise<Date> {
    const result = await observer.execute<{ now: Date }>(sql`select now() as now`);
    return new Date(must(result.rows[0], "now()").now);
  }

  interface DrainReport {
    steps: number;
    actions: {
      claims: typeof claimActions;
      signals: typeof signalActions;
      effects: typeof effectActions;
    };
    clocks: Date[];
    ran: string[];
    ticks: {
      step: number;
      job: string;
      clock: string;
      claimed: number;
      statements: number;
      transactions: number;
      frames: string[];
      pollingOnly?: boolean;
    }[];
  }

  async function scopeRemovals(scope: RunScope) {
    if (!options.runtimeRemovals || !scope.runtimeIds.length) return [];
    return observer
      .select({
        id: agentDataRemovals.id,
        runtimeId: agentDataRemovals.runtimeId,
        retryAt: agentDataRemovals.retryAt,
        serviceDueAt: schedulerServiceWakeups.dueAt,
        serviceRetryAt: schedulerServiceWakeups.retryNotBefore,
      })
      .from(agentDataRemovals)
      .leftJoin(
        schedulerServiceWakeups,
        eq(schedulerServiceWakeups.runtimeId, agentDataRemovals.runtimeId),
      )
      .where(inArray(agentDataRemovals.runtimeId, scope.runtimeIds));
  }

  async function openDemand(scope: RunScope, baseline: Set<string>): Promise<DemandItem[]> {
    return [
      ...(await demand()).filter(
        (item) => !baseline.has(item.key) && !SELF_REARMING.has(item.descriptor),
      ),
      ...(await inputObligations(scope)),
      ...(await scopeRemovals(scope)).map((row) => ({
        key: `agent_data_removals:${row.id}`,
        descriptor: "agent_data_removals",
        id: row.id,
        deadline: latest(row.retryAt, row.serviceDueAt, row.serviceRetryAt),
        detail: `runtime=${row.runtimeId} retryAt=${row.retryAt.toISOString()}`,
      })),
    ];
  }

  const listItems = (items: DemandItem[]) =>
    items.map((i) => `  ${i.descriptor} ${i.id} ${i.detail}`).join("\n");

  function catalogLap(frontier: Date) {
    const run = catalogDriver.lap(frontier);
    return (name: string) =>
      run(name, (tick) => dueWork.runDueWorkJobBatch(db, name, { now: tick }));
  }

  /**
   * Advance explicit database-coherent ticks through inventoried deadlines until no
   * flow-owned demand remains. Every registered job runs at each step and all
   * of its statements stay in the trace. An idle poll (`isIdlePoll`) is
   * relabelled `idle:<job>` and reported in the `idle` bucket, outside `due`
   * and `total`. Periodic runtime safety batches remain recorded separately
   * from flow-owned work, including when their heartbeat becomes due mid-run.
   */
  async function drainDue(
    scope: RunScope,
    baseline: Set<string>,
    /** Observes the fixture runtime around its lease refresh to the step clock. */
    onClock?: (clock: Date, stage: "before lease" | "after lease") => Promise<void>,
  ): Promise<DrainReport> {
    const actionStart = performance.now();
    const report: DrainReport = {
      steps: 0,
      clocks: [],
      ran: [],
      ticks: [],
      actions: { claims: [], signals: [], effects: [] },
    };
    const finish = () => {
      report.actions.claims = claimActions.filter((a) => a.at >= actionStart);
      report.actions.signals = signalActions.filter((a) => a.at >= actionStart);
      report.actions.effects = effectActions.filter((a) => a.at >= actionStart);
      return report;
    };
    const steps = scope.drainSteps ?? 12;
    for (let step = 0; step < steps; step++) {
      if (scope.exactRuntimeSignals) await waitForRuntimeSignals();
      await settle(scope.sockets);
      const open = await openDemand(scope, baseline);
      if (open.length === 0) return finish();
      const deadlines = open.flatMap((item) => (item.deadline ? [item.deadline.getTime()] : []));
      if (deadlines.length === 0)
        throw new Error(`undrainable flow-owned obligations:\n${listItems(open)}`);
      const now = await dbNow();
      const clock = admissibleDueFrontier(
        now,
        deadlines,
        scope.exactRuntimeSignals ? pendingSignals.size : 0,
      );
      const runCatalogJob = catalogLap(clock);
      report.steps += 1;
      report.clocks.push(clock);
      await onClock?.(clock, "before lease");
      // Test-only liveness fixture: pings stamp the lease with PostgreSQL now(),
      // which is incoherent with an advanced clock.
      if (scope.runtimeIds.length)
        await observer
          .update(runtimes)
          .set({ connectionLeaseAt: clock })
          .where(inArray(runtimes.id, scope.runtimeIds));
      await onClock?.(clock, "after lease");
      for (const name of dueWork.registeredDueWorkJobs()) {
        const start = sqlMark(trace);
        const framesBefore = frames.length;
        const label = `${name === "runtime-safety-check" ? "periodic" : "due"}:${name}`;
        // Keep the selected horizon for the whole catalog lap. Fresh inventory
        // admits future-stamped descendants on the next lap, not midway through it.
        const tick = new Date(clock.getTime());
        const result = await inSqlPhase(label, () => runCatalogJob(name));
        if (result.failed > 0 || result.errors.length)
          throw new Error(
            `${name} failed at ${clock.toISOString()}: ${result.errors.map(String).join("; ")}`,
          );
        // Explicit deterministic ticks include the job's post-commit descendants.
        // A later job must not race a producer that is still re-arming its queue.
        await settle(scope.sockets);
        const tickQueries = trace.queries.slice(start.queries);
        report.ticks.push({
          step,
          job: name,
          clock: tick.toISOString(),
          claimed: result.claimed,
          pollingOnly: provenPollingOnly({
            claims: result.claimed,
            effects: tickQueries.some((q) => q.label?.startsWith("effect:")) ? 1 : 0,
            receipts: tickQueries.some((q) => q.label?.startsWith("signal:")) ? 1 : 0,
            writes: tickQueries.some(
              (q) => /\b(insert|update|delete)\b/i.test(q.sql) && q.rowCount !== 0,
            )
              ? 1
              : 0,
            unresolved: pendingSignals.size,
            // No proof admits a whole-catalog skip; retain every measured call.
            crossedEarlierBoundary: true,
          }),
          statements: tickQueries.length,
          transactions: tickQueries.filter((q) => q.kind === "begin").length,
          frames: frames.slice(framesBefore).map((frame) => frame.type),
        });
        if (isIdlePoll(name, result.claimed, start, label)) relabel(start, label, `idle:${name}`);
        else report.ran.push(name);
      }
      if (options.runtimeEffects)
        for (const runtimeId of scope.runtimeIds) {
          // The registered jobs can create runtime effects. Admit their committed
          // due times before polling notifications again on the next step.
          const tick = new Date(Math.max(clock.getTime(), (await dbNow()).getTime()));
          const start = sqlMark(trace);
          const framesBefore = frames.length;
          const effectsBefore = runtimeEffectRuns.length;
          const ran = await drainRuntimeEffects(
            runtimeId,
            tick,
            scope.exactRuntimeSignals ? scope.sockets : undefined,
          );
          const tickQueries = trace.queries.slice(start.queries);
          report.ticks.push({
            step,
            job: "runtime-effects",
            clock: tick.toISOString(),
            claimed: runtimeEffectRuns.length - effectsBefore,
            statements: tickQueries.length,
            transactions: tickQueries.filter((q) => q.kind === "begin").length,
            frames: frames.slice(framesBefore).map((frame) => frame.type),
          });
          if (ran) report.ran.push("runtime-effects");
        }
      const removals = await scopeRemovals(scope);
      if (removals.length) {
        const tick = new Date(Math.max(clock.getTime(), (await dbNow()).getTime()));
        const runtimeIds = new Set(
          removals
            .filter((row) => latest(row.retryAt, row.serviceDueAt, row.serviceRetryAt) <= tick)
            .map((row) => row.runtimeId),
        );
        if (runtimeIds.size > 0) {
          const start = sqlMark(trace);
          const framesBefore = frames.length;
          const claimed = await drainRuntimeRemovals(runtimeIds, tick);
          await settle(scope.sockets);
          const queries = trace.queries.slice(start.queries);
          report.ran.push(AGENT_DATA_REMOVAL_LABEL);
          report.ticks.push({
            step,
            job: AGENT_DATA_REMOVAL_LABEL,
            clock: tick.toISOString(),
            claimed,
            statements: queries.length,
            transactions: queries.filter((q) => q.kind === "begin").length,
            frames: frames.slice(framesBefore).map((frame) => frame.type),
          });
        }
      }
      await scope.afterDrainStep?.(clock);
    }
    throw new Error(
      `due work did not close in ${String(steps)} steps:\n${listItems(await openDemand(scope, baseline))}`,
    );
  }

  /** Drive the real service claim, pass and completion at the selected frontier. */
  async function drainRuntimeRemovals(
    runtimeIds: ReadonlySet<string>,
    clock: Date,
  ): Promise<number> {
    return inSqlPhase(AGENT_DATA_REMOVAL_LABEL, async () => {
      const sessions = localReadySessions().filter((session) => runtimeIds.has(session.runtimeId));
      const passes = await claimDueWakeups(db, {
        lane: "service",
        limit: runtimeIds.size,
        localSessions: sessions,
        now: clock,
      });
      expect(passes.map((wakeup) => wakeup.runtimeId).sort()).toEqual([...runtimeIds].sort());
      for (const wakeup of passes) {
        const { nextDueAt, selfRearm, continuation } = await runRuntimeServicePass(wakeup, {
          db,
          now: () => clock,
        });
        expect(
          await completeWakeup(db, wakeup.runtimeId, wakeup.leaseToken, {
            lane: "service",
            nextDueAt,
            selfRearm,
            continuation,
            selfRearmWhenDue: true,
            failed: false,
            now: clock,
          }),
        ).toBe(true);
      }
      return passes.length;
    });
  }

  /**
   * The runtime pass's effect step for one runtime at the step clock: the
   * pending effects routed to it, each run in its own `runEffectSweep` on the
   * `runtime` lane and labelled `effect:<kind>` (claim, handler and settlement).
   * A selection that finds nothing is an idle poll.
   */
  /** Every runtime-lane effect sweep `drainRuntimeEffects` ran, with its trace range. */
  const runtimeEffectRuns: RuntimeEffectRun[] = [];

  async function drainRuntimeEffects(
    runtimeId: string,
    clock: Date,
    exactSockets?: WebSocket[],
  ): Promise<boolean> {
    const start = sqlMark(trace);
    const due = await inSqlPhase("due:runtime-effects", async () =>
      db
        .select({ id: taskEffects.id, kind: taskEffects.effectKind, payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(
            sql`${effectRoutingSql(undefined, { now: clock })} = ${runtimeId}`,
            eq(taskEffects.state, "pending"),
            sql`${effectiveEffectDueSql()} <= ${clock}::timestamptz`,
          ),
        )
        .orderBy(taskEffects.id),
    );
    if (due.length === 0) {
      const poll = trace.queries.slice(start.queries);
      if (poll.length > 0) {
        expect(poll).toHaveLength(1);
        expect(poll[0]).toMatchObject({
          kind: "statement",
          label: "due:runtime-effects",
          rowCount: 0,
        });
        expect(poll[0]?.sql).toMatch(
          /^select "id", "effect_kind", "payload" from "task_effects" where/,
        );
        expect(trace.checkouts.slice(start.checkouts)).toHaveLength(1);
      }
      relabel(start, "due:runtime-effects", "idle:runtime-effects");
      return false;
    }
    const [runtime] = await observer
      .select({
        connectionId: runtimes.activeConnectionId,
        activeConnectionSeq: runtimes.activeConnectionSeq,
      })
      .from(runtimes)
      .where(eq(runtimes.id, runtimeId));
    const session = must(runtime, "runtime row");
    for (const effect of due) {
      const from = sqlMark(trace);
      await inSqlPhase(
        effectLabel(effect.kind, effect.payload),
        () =>
          runEffectSweep(db, {
            effectIds: [effect.id],
            limit: 1,
            lane: "runtime",
            runtimeId,
            localSessions: [
              {
                runtimeId,
                connectionId: must(session.connectionId, "runtime connection"),
                activeConnectionSeq: must(session.activeConnectionSeq, "runtime connection seq"),
              },
            ],
            now: clock,
            reconciliationProvider: reconcileRuntimeEffectOwner,
          }),
        { absolute: true },
      );
      if (exactSockets) {
        await waitForRuntimeSignals();
        await settle(exactSockets);
      }
      runtimeEffectRuns.push({ effectId: effect.id, kind: effect.kind, from, to: sqlMark(trace) });
    }
    return true;
  }

  /**
   * A poll is idle only when it claimed nothing, wrote no row, and issued no
   * statement or exactly a verified empty-database poll shape. Sweep jobs report
   * `claimed: 0` even when they settle rows, so the claim count alone is not
   * proof; non-idle batches retain their job's accounting phase.
   */
  function isIdlePoll(job: string, claimed: number, start: SqlMark, label = `due:${job}`): boolean {
    if (claimed > 0) return false;
    const poll = trace.queries.slice(start.queries).filter((q) => q.label === label);
    if (
      poll.some(
        (q) =>
          q.kind === "statement" &&
          !/^\s*(select|set|show)\b/i.test(q.sql) &&
          (q.rowCount ?? 0) > 0,
      )
    )
      return false;
    const fingerprint = poll.map((q) => normalizeSql(q.sql));
    const empty = must(emptyPolls.get(job), `empty poll of ${job}`);
    return (
      fingerprint.length === 0 ||
      [empty.fingerprint, empty.steadyFingerprint].some(
        (shape) =>
          shape !== undefined &&
          fingerprint.length === shape.length &&
          fingerprint.every((s, i) => s === shape[i]),
      )
    );
  }

  /** Move the statements and checkouts recorded since `start` from one phase label to another. */
  function relabel(start: SqlMark, from: string, to: string): void {
    for (let i = start.queries; i < trace.queries.length; i++) {
      const query = trace.queries[i];
      if (query?.label === from) trace.queries[i] = { ...query, label: to };
    }
    for (let i = start.checkouts; i < trace.checkouts.length; i++) {
      const checkout = trace.checkouts[i];
      if (checkout?.label === from) trace.checkouts[i] = { ...checkout, label: to };
    }
  }

  /* ── fixture ── */

  let fixtureSeq = 0;

  async function connectPeer(
    runtime: { runtimeId: string; apiKey: string },
    extraCapabilities: readonly string[] = [],
  ): Promise<Peer> {
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(must(server, "runtime server").port)}/ws/runtime`,
    );
    const opened = new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    await Promise.all([opened, ws.issueAdmission(db, runtime)]);
    const send = (frame: object) => {
      ws.send(JSON.stringify(frame));
    };
    let stateSequence = 0;
    const ack = (commandId: string, emitAfter = true) => {
      const entry = peer.commands.find((c) => c.commandId === commandId);
      const result = entry
        ? peer.responders.get(entry.type)?.ackResult?.(entry.command)
        : undefined;
      send({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId,
        accepted: true,
        ...(result ? { result } : {}),
      });
      if (entry && emitAfter) peer.responders.get(entry.type)?.after?.(entry.command, peer);
    };
    const exit = (command: Record<string, unknown>) =>
      peer.ordered({
        type: "AgentExited",
        agentId: String(command.agentId),
        executionGeneration: command.expectedExecutionGeneration as number,
        ...(typeof command.expectedSpawnIncarnationId === "string"
          ? { spawnIncarnationId: command.expectedSpawnIncarnationId }
          : {}),
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      });
    const peer: Peer = {
      ws,
      runtimeId: runtime.runtimeId,
      connectionId: crypto.randomUUID(),
      streamEpoch: crypto.randomUUID(),
      commands: [],
      hold: null,
      held: [],
      responders: new Map(),
      freezeStopActions: [],
      validatorRecycleActions: [],
      ack: (commandId) => {
        ack(commandId);
      },
      ordered: (signal) => {
        stateSequence += 1;
        const envelope = signalEnvelope({
          ...signal,
          streamEpoch: peer.streamEpoch,
          stateSequence,
        });
        let resolve: () => void = () => {
          throw new Error("runtime signal waiter is not initialized");
        };
        const done = new Promise<void>((r) => {
          resolve = r;
        });
        pendingSignals.set(envelope.signalId, { done, resolve });
        signalActions.push({
          ...runtimeOwnerWitness(signal),
          signalId: envelope.signalId,
          type: "type" in signal ? String(signal.type) : "unknown",
          stage: "emitted",
          at: performance.now(),
        });
        if (options.mentionOwnership && state.measuring) {
          const witness = runtimeOwnerWitness(signal);
          const value = signal as Record<string, unknown>;
          const stateValue = value.state;
          if (
            (typeof witness.agentId === "string" || typeof witness.agentId === "number") &&
            typeof witness.executionGeneration === "number" &&
            typeof witness.spawnIncarnationId === "string"
          )
            receiptOwners.push({
              signalId: envelope.signalId,
              type: String(value.type),
              agentId: String(witness.agentId),
              executionGeneration: witness.executionGeneration,
              spawnIncarnationId: witness.spawnIncarnationId,
              stateSequence,
              ...(stateValue &&
              typeof stateValue === "object" &&
              "newState" in stateValue &&
              typeof stateValue.newState === "string"
                ? { state: stateValue.newState }
                : {}),
            });
        }
        send(envelope);
        return envelope.signalId;
      },
    };
    // A spawned agent starts and reports ready; delivered inputs get no consumption.
    peer.responders.set("SpawnAgent", {
      after: (command) => {
        const identity = spawnIdentity(command);
        const spawned = peer.ordered({ type: "AgentSpawned", ...identity, pid: 4242 });
        const emitIdle = () => {
          const idle = peer.ordered({
            type: "AgentStateChanged",
            ...identity,
            state: { newState: "idle" },
          });
          return must(pendingSignals.get(idle), "emitted idle receipt").done;
        };
        if (options.spawnReceiptsBeforeSettlement) {
          const { commandId } = must(
            peer.commands.findLast((entry) => entry.command === command),
            "spawn command was recorded before its ACK",
          );
          const key = `${identity.agentId}:${identity.executionGeneration}:${identity.spawnIncarnationId}`;
          expect(spawnReceipts.has(key), "one receipt pair per spawn owner").toBe(false);
          recordSpawnReceiptAction({ commandId, stage: "ack" });
          spawnReceipts.set(key, {
            commandId,
            // The Spawned handler precedes Idle routing. Independently owned
            // root publication finalizers retain their exact marker origins;
            // ACK-side settlement joins both real receipt handlers.
            done: must(pendingSignals.get(spawned), "emitted spawn receipt")
              .done.then(() => {
                recordSpawnReceiptAction({ commandId, stage: "spawn-completed" });
                const done = emitIdle();
                recordSpawnReceiptAction({ commandId, stage: "idle-emitted" });
                return done;
              })
              .then(() => {
                recordSpawnReceiptAction({ commandId, stage: "receipts-completed" });
              }),
          });
        } else {
          void emitIdle();
        }
      },
    });
    // A validator's worktree detaches at exactly the Result commit it names.
    peer.responders.set("CheckoutReviewHead", {
      ackResult: (command) => ({ headSha: String(command.sha).toLowerCase() }),
    });
    peer.responders.set("RemoveCheckout", { ackResult: () => ({ done: true }) });
    peer.responders.set("RemoveAgent", { ackResult: () => ({ done: true }) });
    // A stopped agent exits at the exact incarnation the stop named.
    peer.responders.set("StopAgent", {
      after: (command) => {
        exit(command);
      },
    });
    ws.on("message", (raw: RawData) => {
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(rawText(raw)));
      if (!parsed.success) return;
      const command = parsed.data.command as Record<string, unknown> & { type: string };
      peer.commands.push({ commandId: parsed.data.commandId, type: command.type, command });
      if (
        command.type === "StopAgent" &&
        command.reason === "goal acceptance freeze" &&
        String(command.agentId) === String(peer.freezeStopAgentId)
      ) {
        const commandId = parsed.data.commandId;
        const record = (stage: string) => peer.freezeStopActions.push({ commandId, stage });
        record("exit");
        const signalId = exit(command);
        void must(pendingSignals.get(signalId), "freeze exit predecessor").done.then(() => {
          record("exit-completed");
          record("ack");
          ack(commandId, false);
        });
        return;
      }
      const recycle = activeRecycleStops.get(parsed.data.commandId);
      if (peer.validatorRecycleOrder && recycle && command.type === "StopAgent") {
        // The wire identity and the active durable token distinguish validator recycling.
        expect(command).toMatchObject({
          agentId: recycle.agentId,
          expectedExecutionGeneration: recycle.executionGeneration,
          expectedSpawnIncarnationId: recycle.spawnIncarnationId,
        });
        expect(recycle.target).toBe(recycle.agentId);
        expect(recycle.runtimeId).toBe(peer.runtimeId);
        expect(recycle.payload).toMatchObject({
          validatorRecycleToken: `validator:${recycle.agentId}:recycle:${String(recycle.executionGeneration)}`,
        });
        const commandId = parsed.data.commandId;
        const record = (stage: string, signalId?: string) =>
          peer.validatorRecycleActions.push({
            commandId,
            stage,
            ...(signalId ? { signalId } : {}),
          });
        const emitExit = () => {
          const signalId = exit(command);
          record("exit", signalId);
          return must(pendingSignals.get(signalId), "recycle exit predecessor").done.then(() => {
            record("exit-completed", signalId);
          });
        };
        if (
          peer.validatorRecycleOrder === "exit-first" ||
          peer.validatorRecycleOrder === "exit-first-once"
        ) {
          if (peer.validatorRecycleOrder === "exit-first-once")
            peer.validatorRecycleOrder = "ack-first";
          // Real receipt transaction (including confirmation) commits before ACK.
          void emitExit().then(() => {
            record("ack");
            ack(commandId, false);
          });
        } else {
          // The real stop handler's confirmation commits before the old exit.
          // Opt-in only: never defer exits in the default responder.
          recycleExits.set(recycle.id, () => {
            record("effect-completed");
            void emitExit();
          });
          record("ack");
          ack(commandId, false);
        }
        return;
      }
      if (peer.hold?.(command)) peer.held.push(parsed.data.commandId);
      else peer.ack(parsed.data.commandId);
    });
    send(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        ...runtime,
        connectionId: peer.connectionId,
        instanceId: TEST_RUNTIME_INSTANCE_ID,
        version: "test",
        capabilities: [...new Set([...(options.capabilities ?? []), ...extraCapabilities])],
        availableAdapters: SQL_BUDGET_ADAPTERS,
      }),
    );
    await ws.waitForAdmission();
    return peer;
  }

  async function openBrowserSocket(
    path: string,
    cookie: string,
  ): Promise<{ ws: WebSocket; frames: BrowserFrame[] }> {
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(must(server, "runtime server").port)}${path}`,
      {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      },
    );
    const received: BrowserFrame[] = [];
    ws.on("message", (raw: RawData) => {
      received.push(JSON.parse(rawText(raw)) as BrowserFrame);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    return { ws, frames: received };
  }

  /** A signed-up user with an organization, a session cookie and a `/ws/user` subscriber. */
  async function createAccount(): Promise<Account> {
    fixtureSeq += 1;
    const handle = `sqlbudget${String(fixtureSeq)}${ulid().slice(-6).toLowerCase()}`;
    const signed = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `${handle}@test.local`,
      password: PASSWORD,
      handle,
      organizationHandle: `org-${handle}`,
    });
    const cookie = must(signed.headers.get("cookie"), "session cookie");
    const user = await openBrowserSocket("/ws/user", cookie);
    await waitFor(
      () =>
        user.frames.some(
          (frame) => frame.type === "noticesChanged" && frame.accountId === signed.organizationId,
        ),
      { message: "/ws/user never sent its connect-time noticesChanged frame" },
    );
    return {
      headers: signed.headers,
      cookie,
      userId: signed.userId,
      accountId: signed.organizationId,
      user: user.ws,
    };
  }

  /** Report `agentIds` running idle on `peer` (one ActiveAgents snapshot). */
  async function reportLiveAgents(
    peer: Peer,
    agentIds: number[],
    incarnation: string,
  ): Promise<void> {
    peer.ws.send(
      JSON.stringify(
        signalEnvelope(
          activeAgentsSignal(
            agentIds.map((id) => ({
              agentId: String(id),
              executionGeneration: 1,
              spawnIncarnationId: incarnation,
              turnEpoch: 4,
              state: "idle",
              pid: 1234,
            })),
            peer.connectionId,
            { streamEpoch: peer.streamEpoch, stateSequenceHighWater: 0 },
          ),
        ),
      ),
    );
    await peer.ws.waitForReady();
    await must(server, "runtime server").settle();
  }

  /**
   * A running task on its own connected runtime, with the coordinator (and
   * optionally the worker) live and idle, and a `/ws/ui` subscriber.
   */
  async function createLiveTask(
    account: Account,
    opts: LiveTaskOptions = {},
  ): Promise<LiveTaskFixture> {
    const runtime = await createTestRuntime(db, {
      accountId: account.accountId,
      availableAdapters: SQL_BUDGET_ADAPTERS,
    });
    const scaffold = await scaffoldTask(db, {
      withWorker: opts.liveWorker === true,
      coordinatorState: "idle",
      taskStatus: "running",
      ...opts.scaffold,
      accountId: account.accountId,
      userId: account.userId,
      withRuntime: {
        coordinatorRuntimeId: runtime.runtimeId,
        ...(opts.liveWorker ? { workerRuntimeId: runtime.runtimeId } : {}),
      },
    });
    const incarnation = crypto.randomUUID();
    await db
      .update(tasks)
      .set({ runtimeId: runtime.runtimeId })
      .where(eq(tasks.id, scaffold.taskId));
    const extra = (await opts.beforeConnect?.(scaffold, runtime.runtimeId)) ?? [];
    const live = [
      scaffold.coordinator.id,
      ...(opts.liveWorker ? [must(scaffold.worker, "worker").id] : []),
      ...extra,
    ];
    if (opts.verifiedGit) {
      await seedVerifiedGitAgents(db, scaffold, live, FIXTURE_GIT_ROUTE);
    }
    for (const id of live) {
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          turnIncarnationId: incarnation,
          executionGeneration: 1,
          turnEpoch: 4,
          pid: 1234,
          state: "idle",
        })
        .where(eq(agents.id, id));
      await seedAgentLifecycleProjection(db, id);
    }
    await db
      .update(runtimes)
      .set({ lastUsageProbeAt: new Date() })
      .where(eq(runtimes.id, runtime.runtimeId));
    const peer = await connectPeer(runtime, opts.extraCapabilities);
    await reportLiveAgents(peer, live, incarnation);
    if (options.runtimeRemovals) {
      // The periodic inventory sweep is not owned by a closure.
      await observer
        .update(runtimes)
        .set({ worktreeSweepDueAt: sql`date_trunc('milliseconds', now()) + interval '1 day'` })
        .where(eq(runtimes.id, runtime.runtimeId));
    }
    const ui = await openBrowserSocket(`/ws/ui?taskId=${scaffold.taskId}`, account.cookie);
    await settle([ui.ws, account.user]);
    expect(uiSubscriberCountForTests(scaffold.taskId)).toBeGreaterThan(0);
    expect(hasUserSubscribers(scaffold.accountId)).toBe(true);
    return {
      account,
      scaffold,
      headers: account.headers,
      cookie: account.cookie,
      runtime,
      peer,
      ui: ui.ws,
      user: account.user,
    };
  }

  /** Default scope of a live-task fixture: its task, its runtime, its browser sockets. */
  function scopeOf(fixture: LiveTaskFixture, extraTaskIds: string[] = []): RunScope {
    return {
      projectId: fixture.scaffold.projectId,
      taskIds: [fixture.scaffold.taskId, ...extraTaskIds],
      runtimeIds: [fixture.runtime.runtimeId],
      // Browser sockets only: a client ping on the runtime socket is a lease write.
      sockets: [fixture.ui, fixture.user],
    };
  }

  /** A runtime-session JWT for `agent` on `scaffold`'s task (execution generation 1). */
  function mcpToken(
    scaffold: ScaffoldResult,
    agent: { wireName: string },
    role: "coordinator" | "worker",
    taskNumber = scaffold.taskNumber,
  ): Promise<string> {
    return signMcpJwt(
      {
        sub: agent.wireName,
        task: formatTaskSessionClaimForTest(taskNumber),
        projectId: scaffold.projectId,
        role,
        executionGeneration: 1,
      },
      getMcpJwtSecret(),
    );
  }

  /** One JSON-RPC `tools/call` through the real `/mcp` handler; the body runs in `pre-tx`. */
  async function callMcpTool(
    token: string,
    name: string,
    args: Record<string, string | number | boolean>,
    requestId: number | string = 1,
  ): Promise<McpToolResponse> {
    const response = await inSqlPhase("pre-tx", () =>
      handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "mcp-protocol-version": "2024-11-05",
            ...(name === "assign" || name === "ask_agent" ? { "x-unc-client": "workers" } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      ),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as McpToolResponse;
  }

  /* ── measurement ── */

  async function withReplicaPort<T>(fn: () => Promise<T>): Promise<T> {
    const previous = browserPublications();
    const network = replicaTestNetwork();
    const transport = new ReplicaTransport(network.endpoint().io);
    await transport.start();
    const broadcast = transport.broadcast.bind(transport);
    transport.broadcast = (...args: Parameters<ReplicaTransport["broadcast"]>) => {
      if (state.measuring && args[0] === "browser") {
        state.browserBroadcasts += 1;
        state.browserLog.push({ mark: sqlMark(trace), batch: currentPublicationBatch() });
        if (options.mentionOwnership) {
          const value = args[1];
          if (
            value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            !(value instanceof Date)
          ) {
            const message = value as Record<string, unknown>;
            const text = message.type === "task-raw" ? message.text : undefined;
            const frame: unknown =
              typeof text === "string"
                ? JSON.parse(text)
                : message.type === "user"
                  ? message.signal
                  : undefined;
            if (
              frame &&
              typeof frame === "object" &&
              "type" in frame &&
              frame.type === "TaskEntityChanged"
            ) {
              const f = frame as Record<string, unknown>;
              const entity = f.entity;
              const pending =
                entity && typeof entity === "object" && "agentInputPending" in entity
                  ? entity.agentInputPending
                  : undefined;
              const completeGap =
                f.fromVersion === null &&
                f.agentPatch === undefined &&
                isDeepStrictEqual(f.lazySlices, taskEntityLazySliceEnum) &&
                isDeepStrictEqual(f.actions, taskEntityActionTargetEnum) &&
                entity !== null &&
                typeof entity === "object" &&
                "id" in entity &&
                entity.id === f.taskId &&
                "projectId" in entity &&
                entity.projectId === f.projectId &&
                taskEntitySchema.safeParse({ ...entity, version: f.toVersion }).success;
              if (
                typeof f.taskId === "string" &&
                typeof f.projectId === "string" &&
                (typeof f.fromVersion === "number" || (f.fromVersion === null && completeGap)) &&
                typeof f.toVersion === "number" &&
                typeof pending === "boolean"
              )
                ownershipFrames.push({
                  taskId: f.taskId,
                  projectId: f.projectId,
                  fromVersion: f.fromVersion,
                  ...(completeGap ? { completeGap: true as const } : {}),
                  toVersion: f.toVersion,
                  agentInputPending: pending,
                  markerIds: [...(currentPublicationBatch()?.markerIds ?? [])],
                  mark: sqlMark(trace),
                });
            }
          }
        }
      }
      return broadcast(...args);
    };
    const port = new BrowserPublications(db, transport, {
      deliver: () => Promise.resolve(),
      pty: () => undefined,
      reconnect: () => undefined,
      localPtyViewers: () => [],
    });
    installBrowserPublications(port);
    try {
      return await fn();
    } finally {
      installBrowserPublications(previous);
      await port.close();
      await transport.close();
    }
  }

  /** Drain fixture demand unmeasured and assert the inventory is empty before measuring. */
  async function openRun(scope: RunScope, prepare?: () => Promise<void>): Promise<OpenRun> {
    trace.stop();
    await prepare?.();
    // Sessions of earlier fixtures have no pinging peer, so their leases age
    // past the TTL on suite wall time and the lease-expiry sweep would release
    // one inside this run's window. Pin them ahead of the database clock.
    await observer
      .update(runtimes)
      .set({ connectionLeaseAt: sql`date_trunc('milliseconds', now()) + interval '1 day'` })
      .where(
        and(
          isNotNull(runtimes.activeConnectionId),
          scope.runtimeIds.length ? notInArray(runtimes.id, scope.runtimeIds) : undefined,
        ),
      );
    await drainDue(scope, new Set());
    const items = await demand();
    const unexpected = items.filter((i) => !SELF_REARMING.has(i.descriptor));
    expect(unexpected.map((i) => `${i.descriptor} ${i.detail}`)).toEqual([]);
    consoleErrors.length = 0;
    state.procedureEntry = null;
    return {
      scope,
      baseline: new Set(items.map((item) => item.key)),
      framesBefore: frames.length,
      broadcastsBefore: state.browserBroadcasts,
      gateTimeoutsBefore: publicationGateTimeouts(),
    };
  }

  /** Start recording a run (call right before the request). */
  function startRecording(cold: boolean): void {
    // Cold: the auth instance is rebuilt inside the measured request.
    if (cold) resetAuthForTests();
    state.measuring = true;
    ownershipFrames.length = 0;
    receiptOwners.length = 0;
    recordingStartedAt = performance.now();
    trace.start();
  }

  /**
   * Every pending input of the scope's tasks went out in exactly one SendInput
   * to its target agent, and every SendInput of the run carries one of them.
   */
  async function assertInputsSentOnce(run: OpenRun): Promise<void> {
    const rows = await scopeInputs(run.scope);
    const describe = (row: typeof pendingAgentInputs.$inferSelect) =>
      `${row.kind} ${row.id} target=${String(row.targetAgentId)} attempt=${row.deliveryAttemptId ?? "-"}`;
    expect(
      rows.filter((row) => framesFor(row).length !== 1).map(describe),
      "inputs not sent exactly once to their target",
    ).toEqual([]);
    const owned = new Set([
      ...rows.map((row) => `${String(row.targetAgentId)}:${row.deliveryAttemptId ?? ""}`),
      ...(run.scope.consumedDeliveries?.() ?? []),
    ]);
    expect(
      runFrames(run)
        .filter((s) => s.type === "SendInput")
        .filter((s) => !owned.has(`${s.agentId ?? ""}:${s.deliveryAttemptId ?? ""}`)),
      "SendInput frames matching no pending input of the task",
    ).toEqual([]);
  }

  /** Runtime commands written since the run opened. */
  function runFrames(run: OpenRun): RuntimeFrame[] {
    return frames.slice(run.framesBefore);
  }

  /** The single recorded SendInput carrying the given delivery attempt to the agent. */
  function sendInputMark(
    run: OpenRun,
    expected: { attemptId: string; agentId: string },
    label: string,
  ): SqlMark {
    const matches = runFrames(run).filter(
      (s) =>
        s.type === "SendInput" &&
        s.deliveryAttemptId === expected.attemptId &&
        s.agentId === expected.agentId,
    );
    expect(matches, `${label}: SendInput for attempt ${expected.attemptId}`).toHaveLength(1);
    return must(matches[0], label).mark;
  }

  const later = (...marks: SqlMark[]): SqlMark =>
    marks.reduce((a, b) => (b.queries > a.queries ? b : a));

  /**
   * The trace position right after the COMMIT of the one transaction whose
   * statement matches `match` and changed rows (e.g. the Result acceptance).
   */
  function commitMarkOf(match: (q: SqlQuery) => boolean, label: string): SqlMark {
    const writes = trace.queries.filter(
      (q) => q.kind === "statement" && (q.rowCount ?? 0) > 0 && match(q),
    );
    expect(
      writes.map((q) => `${q.label ?? "-"}: ${q.sql}`),
      label,
    ).toHaveLength(1);
    const write = must(writes[0], label);
    const index = trace.queries.findIndex(
      (q) =>
        q.kind === "commit" &&
        q.client === write.client &&
        q.transaction === write.transaction &&
        q.issuedAt >= write.issuedAt,
    );
    expect(index, `${label}: commit`).toBeGreaterThanOrEqual(0);
    const commit = must(trace.queries[index], label);
    return {
      queries: index + 1,
      checkouts: trace.checkouts.filter((c) => c.issuedAt <= commit.issuedAt).length,
    };
  }

  /** Drain due work, stop recording and cut the trace into buckets. */
  async function closeRun(
    run: OpenRun,
    flow: string,
    name: string,
    /** A function is evaluated after the due drain (a checkpoint the drain may reach). */
    cut: CloseMarks | (() => CloseMarks),
    close: CloseOptions = {},
  ): Promise<Measurement> {
    const drain = await drainDue(run.scope, run.baseline);
    if (close.inputs !== "skip") await assertInputsSentOnce(run);
    const end = sqlMark(trace);
    const marks = typeof cut === "function" ? cut() : cut;
    state.measuring = false;
    trace.stop();
    expect(consoleErrors).toEqual([]);
    const start: SqlMark = { queries: 0, checkouts: 0 };
    // Idle polls are scheduler overhead, not flow cost: reported apart, never in a flow bucket.
    const idle = (record: { label?: string }) => record.label?.startsWith("idle:") === true;
    const periodic = (record: { label?: string }) => record.label?.startsWith("periodic:") === true;
    const overhead = (record: { label?: string }) => idle(record) || periodic(record);
    const teardown = (record: { label?: string }) =>
      close.teardown?.(record.label ?? "") === true && !overhead(record);
    const flowPart = (slice: SqlSlice): SqlSlice => ({
      queries: slice.queries.filter((q) => !overhead(q) && !teardown(q)),
      checkouts: slice.checkouts.filter((c) => !overhead(c) && !teardown(c)),
    });
    const idlePart = (slice: SqlSlice): SqlSlice => ({
      queries: slice.queries.filter(idle),
      checkouts: slice.checkouts.filter(idle),
    });
    const whole = sqlSlice(trace, start, end);
    const dueTail = sqlSlice(trace, marks.settled, end);
    const procedureEntry = must(state.procedureEntry, "procedure never entered");
    const firstFrame = Object.entries(marks.cumulative)
      .filter(([k]) => k.startsWith("frame"))
      .map(([, mark]) => mark)
      .sort((a, b) => a.queries - b.queries)[0];
    const settledSlice = close.settledByTransactionOrigin
      ? sqlSliceByTransactionOrigin(
          trace,
          marks.settledFrom,
          marks.settled,
          close.settledPriorPhases,
          { publicationMarkerOrigins: options.publicationMarkerOrigins },
        )
      : undefined;
    const m: Measurement = {
      flow,
      run: name,
      ...(options.mentionOwnership
        ? {
            ownership: {
              taskId: run.scope.taskIds[0] ?? "",
              projectId: run.scope.projectId ?? "",
              // Ownership marks index the charged ledger; raw partitions remain unchanged.
              frames: ownershipFrames.map((frame) => ({
                ...frame,
                mark: {
                  queries: whole.queries.slice(0, frame.mark.queries).filter((q) => !overhead(q))
                    .length,
                  checkouts: whole.checkouts
                    .slice(0, frame.mark.checkouts)
                    .filter((c) => !overhead(c)).length,
                },
              })),
              receipts: [...receiptOwners],
              spawns: runFrames(run)
                .filter((frame) => frame.type === "SpawnAgent")
                .flatMap((frame) =>
                  typeof frame.agentId === "string" &&
                  typeof frame.command.executionGeneration === "number" &&
                  typeof frame.command.spawnIncarnationId === "string"
                    ? [
                        {
                          agentId: frame.agentId,
                          executionGeneration: frame.command.executionGeneration,
                          spawnIncarnationId: frame.command.spawnIncarnationId,
                        },
                      ]
                    : [],
                ),
              cut: whole.queries.slice(0, marks.settledFrom.queries).filter((q) => !overhead(q))
                .length,
            },
          }
        : {}),
      publication: publicationCounts(whole.queries, firstFrame, run),
      auth: whole.queries.filter((q) => q.label === "auth"),
      preEntry: sqlSlice(trace, start, procedureEntry).queries,
      checkouts: whole.checkouts.filter((c) => !overhead(c)).length,
      buckets: {
        ...Object.fromEntries(
          Object.entries(marks.cumulative).map(([k, mark]) => [
            k,
            flowPart(sqlSlice(trace, start, mark)),
          ]),
        ),
        ...Object.fromEntries(
          Object.entries(marks.requestPath ?? {}).map(([k, mark]) => {
            const slice = flowPart(sqlSlice(trace, start, mark));
            return [
              k,
              {
                queries: slice.queries.filter((q) => isRequestPathLabel(q.label)),
                checkouts: slice.checkouts.filter((c) => isRequestPathLabel(c.label)),
              },
            ];
          }),
        ),
        settled: flowPart(
          settledSlice?.settled ?? sqlSlice(trace, marks.settledFrom, marks.settled),
        ),
        ...(settledSlice ? { settledPriorTail: flowPart(settledSlice.priorTail) } : {}),
        toSettled: flowPart(sqlSlice(trace, start, marks.settled)),
        due: flowPart(dueTail),
        idle: idlePart(whole),
        periodic: {
          queries: whole.queries.filter(periodic),
          checkouts: whole.checkouts.filter(periodic),
        },
        teardown: {
          queries: whole.queries.filter(teardown),
          checkouts: whole.checkouts.filter(teardown),
        },
        total: {
          queries: whole.queries.filter((q) => !overhead(q)),
          checkouts: whole.checkouts.filter((c) => !overhead(c)),
        },
        ...close.extra?.(),
      },
    };
    expect(spawnReceipts.size, "every spawn settlement joined its real receipts").toBe(0);
    // Every driver call belongs to exactly one reported accounting partition.
    for (const kind of ["queries", "checkouts"] as const) {
      const accounted = ["total", "idle", "periodic"].flatMap<SqlCheckout>(
        (key) => must(m.buckets[key], key)[kind],
      );
      expect(accounted, `${flow}/${name}: closed ${kind}`).toHaveLength(whole[kind].length);
      expect(new Set(accounted), `${flow}/${name}: exact ${kind}`).toEqual(new Set(whole[kind]));
    }
    assertCleanTransactions(
      `${flow}/${name}/periodic`,
      must(m.buckets.periodic, "periodic").queries,
    );
    const audit = process.env.UNC_SQL_BUDGET_AUDIT;
    if (audit)
      writeFileSync(
        `${audit}.${flow}.${name}.json`,
        JSON.stringify({
          ...m,
          drain,
          actions: {
            claims: claimActions.filter((a) => a.at >= recordingStartedAt),
            signals: signalActions.filter((a) => a.at >= recordingStartedAt),
            effects: effectActions.filter((a) => a.at >= recordingStartedAt),
          },
        }),
      );
    if (close.record !== false) report(m);
    return m;
  }

  function publicationCounts(
    queries: readonly SqlQuery[],
    frame: SqlMark | undefined,
    run: OpenRun,
  ): PublicationCounts {
    const inserts = queries.filter((q) => MARKER_INSERT.test(q.sql));
    const perTx = new Map<number, number>();
    for (const q of inserts)
      if (q.transaction !== null) perTx.set(q.transaction, (perTx.get(q.transaction) ?? 0) + 1);
    return {
      markerInserts: inserts.length,
      markerDeletes: queries.filter((q) => MARKER_DELETE.test(q.sql)).length,
      lazyInserts: inserts.filter((q) => q.transaction === null).length,
      maxInsertsPerTx: Math.max(0, ...perTx.values()),
      broadcasts: state.browserBroadcasts - run.broadcastsBefore,
      beforeFrame: frame
        ? trace.queries.slice(0, frame.queries).filter((q) => q.tag === PUBLICATION_TAG).length
        : 0,
      gateTimeouts: publicationGateTimeouts() - run.gateTimeoutsBefore,
    };
  }

  function report(m: Measurement): void {
    const cell = (slice: SqlSlice): BaselineCell => {
      const c = sqlCounts(slice.queries);
      return {
        statements: c.statements,
        transactions: c.transactions,
        rollbacks: c.rollbacks,
        checkouts: slice.checkouts.length,
        duplicates: topDuplicatesCell(slice.queries),
      };
    };
    const row: BaselineRow = {
      flow: m.flow,
      run: m.run,
      publication: m.publication,
      auth: cell({ queries: m.auth, checkouts: [] }),
      checkouts: m.checkouts,
      buckets: Object.fromEntries(Object.entries(m.buckets).map(([k, slice]) => [k, cell(slice)])),
    };
    console.log(`${options.reportPrefix} ${JSON.stringify(row)}`);
    if (process.env.UNC_SQL_BUDGET_VERBOSE)
      for (const [checkpoint, slice] of Object.entries(m.buckets))
        if (slice.queries.length)
          console.log(
            formatSqlReport(`${m.flow}/${m.run}/${checkpoint}`, slice.queries, {
              checkouts: slice.checkouts,
            }),
          );
    if (process.env.UNC_SQL_BUDGET_RAW)
      appendFileSync(
        process.env.UNC_SQL_BUDGET_RAW,
        `${JSON.stringify({ flow: m.flow, run: m.run, buckets: m.buckets })}\n`,
      );
    measured.push(row);
  }

  /**
   * Balanced transactions (rollbacks only where `expectedRollback` accepts
   * them), `preEntry === auth` when `singleRequest`, and flow buckets within
   * their pinned budgets. Idle and periodic overhead remain reported separately.
   */
  function assertBudgets(
    m: Measurement,
    budgets: Partial<Record<string, SqlBudget | null>>,
    opts: {
      expectedRollback?: (transaction: readonly SqlQuery[]) => boolean;
      singleRequest?: boolean;
      teardownEmpty?: boolean;
    } = {},
  ): void {
    const total = must(m.buckets.total, "total bucket");
    assertCleanTransactions(`${m.flow}/${m.run}`, total.queries, opts.expectedRollback);
    if (opts.teardownEmpty !== false) expect(m.buckets.teardown?.queries).toEqual([]);
    // One request per run: everything before the procedure body is its auth.
    if (opts.singleRequest !== false)
      expect(m.preEntry, "statements before the procedure body are auth").toEqual(m.auth);
    assertSqlBudget(`${m.flow}/${m.run}/auth`, m.auth, budgets.auth);
    for (const [checkpoint, slice] of Object.entries(m.buckets)) {
      // Each idle poll matched its empty-database poll; that cost is pinned once, as `idleSweep`.
      // `frameNoPublish` is a report column; `frame` carries the gate.
      // Periodic heartbeats are reported and transaction-checked by closeRun.
      if (checkpoint === "idle" || checkpoint === "periodic" || checkpoint === "frameNoPublish")
        continue;
      const label = `${m.flow}/${m.run}/${checkpoint}`;
      assertSqlBudget(label, slice.queries, budgets[checkpoint], slice.checkouts);
    }
  }

  /** The inventory-coverage case: every registered job is cataloged or listed with a reason. */
  async function assertInventoryCoverage(idleSweep: SqlBudget): Promise<void> {
    const registered = dueWork.registeredDueWorkJobs();
    expect(registered).toEqual(
      expect.arrayContaining([
        "socket-free-effects",
        "runtime-safety-check",
        "task-quiescence",
        "task-notification-conditions",
        "review-ready-notification",
        "effect-lease-recovery",
        "remote-hook-change-consumer",
        "staged-forge-outbox-dispatch",
        "staged-forge-outbox-reconcile",
      ]),
    );
    expect(registered).not.toContain("gitlab-bot-change-consumer");
    expect(registered).not.toContain("github-app-cutover-consumer");
    // Each job claims a cataloged queue or is a listed special protocol.
    expect(registered.filter((job) => !claimsByJob.has(job) && !(job in SPECIAL_DUE_JOBS))).toEqual(
      [],
    );
    expect(Object.keys(SPECIAL_DUE_JOBS).filter((job) => !registered.includes(job))).toEqual([]);
    // A special job must name a queue the inventory actually reads.
    const queues = new Set(specialQueues.map((q) => q.name));
    expect(
      Object.entries(SPECIAL_DUE_JOBS).filter(
        ([, queue]) => !queues.has(queue) && !catalog.has(queue) && queue !== "in-process",
      ),
    ).toEqual([]);
    expect(Object.values(SPECIAL_DUE_JOBS).filter((q) => q === "in-process")).toHaveLength(1);
    // Every special queue reads its real columns.
    for (const queue of specialQueues)
      await expect(queue.read(), queue.name).resolves.toBeDefined();
    for (const job of Object.keys(PRIVATE_DESCRIPTORS))
      expect(claimsByJob.get(job), job).toBeDefined();
    const cataloged = [...catalog.values()];
    const uncataloged = [...claimsByJob].flatMap(([job, claims]) =>
      claims.filter((c) => !cataloged.some((d) => sameQueue(d, c.descriptor))).map(() => job),
    );
    expect(uncataloged).toEqual([]);
    for (const [name, value] of Object.entries(dueWorkColumns))
      if (isDescriptor(value)) expect(cataloged, name).toContain(value);
    // Idle polls are excluded from every flow bucket; their cost is pinned here, once.
    expect([...emptyPolls.keys()]).toEqual(registered);
    const reseal = must(emptyPolls.get("account-key-reseal"), "account-key-reseal idle poll");
    expect(sqlCounts(reseal.queries, reseal.checkouts)).toEqual({
      statements: 4,
      transactions: 1,
      commits: 1,
      rollbacks: 0,
      savepoints: 0,
      releases: 0,
      checkouts: 1,
    });
    // Idle polls of the 1-2 s claim-only jobs: autocommit reads only, no explicit transaction.
    for (const [job, statements] of [
      ["integration-schedule-tick", 1],
      ["remote-hook-change-consumer", 1],
      ["effect-lease-recovery", 2],
    ] as const) {
      const poll = must(emptyPolls.get(job), `${job} idle poll`);
      expect(sqlCounts(poll.queries, poll.checkouts), job).toEqual({
        statements,
        transactions: 0,
        commits: 0,
        rollbacks: 0,
        savepoints: 0,
        releases: 0,
        checkouts: statements,
      });
    }
    const changePoll = must(
      emptyPolls.get("remote-hook-change-consumer"),
      "remote hook change discovery",
    );
    expect(changePoll.queries[0]?.sql).toMatch(
      /^select .* from "integration_change_events" where .*"provider" in .*"consumed_at" is null.* limit /,
    );
    const sweep = idleSweepPhases().map(([, poll]) => poll);
    console.info(
      "EXPLICIT_IDLE_SWEEP",
      options.label,
      sqlCounts(
        sweep.flatMap((poll) => poll.queries),
        sweep.flatMap((poll) => poll.checkouts),
      ),
    );
    assertSqlBudget(
      "idleSweep",
      sweep.flatMap((poll) => poll.queries),
      idleSweep,
      sweep.flatMap((poll) => poll.checkouts),
    );
  }

  return {
    get db() {
      return db;
    },
    get observer() {
      return observer;
    },
    get trace() {
      return trace;
    },
    get server() {
      return server;
    },
    frames,
    state,
    markProcedureEntry,
    deliveryOrigin,
    spawnReceiptActions,
    spawnsCompleted,
    /** Gate each effect settlement (requires `spawnReceiptsBeforeSettlement`); `undefined` clears it. */
    gateEffectSettlement(gate: typeof effectSettlementGate): void {
      expect(options.spawnReceiptsBeforeSettlement, "settlement spy installed").toBe(true);
      effectSettlementGate = gate;
    },
    get ownershipFrames(): readonly SqlOwnedFrame[] {
      return ownershipFrames;
    },
    settle,
    observeStagedDelivery,
    waitForRuntimeSignals,
    async waitForSqlPoolIdle(): Promise<void> {
      await waitFor(() => pool.totalCount === pool.idleCount && pool.waitingCount === 0, {
        message: "the runtime wait retains a PostgreSQL connection",
      });
    },
    dbNow,
    drainDue,
    catalogLap,
    createAccount,
    createLiveTask,
    connectPeer,
    reportLiveAgents,
    mcpToken,
    callMcpTool,
    openBrowserSocket,
    scopeOf,
    withReplicaPort,
    openRun,
    startRecording,
    runFrames,
    sendInputMark,
    later,
    commitMarkOf,
    closeRun,
    assertBudgets,
    assertInventoryCoverage,
    runtimeEffectRuns,
    catalogDriver,
  };
}

/**
 * `effect:<kind>`; a `db_repair` also names its repair family
 * (`effect:db_repair:<repairKey prefix>`), so cancellation and exit follow-ups
 * classify apart.
 */
function effectLabel(kind: string, payload: unknown): string {
  if (kind !== "db_repair") return `effect:${kind}`;
  const key =
    typeof payload === "object" && payload !== null && "repairKey" in payload
      ? String(payload.repairKey)
      : "";
  const family = key.split(":")[0] ?? "";
  return `effect:db_repair:${family === "" ? "-" : family}`;
}

/* ───────────────────────────── baseline table ───────────────────────────── */

function range(values: number[], withMedian = false): string {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) return String(min);
  const sorted = [...values].sort((a, b) => a - b);
  const p50 = must(sorted[Math.floor((sorted.length - 1) / 2)], "median");
  return `${String(min)}–${String(max)}${withMedian ? ` (p50 ${String(p50)})` : ""}`;
}

/** Racy variants report these without gating them; the table adds their median. */
const FRAME_BUCKETS = new Set(["frame", "frame1", "frame2"]);

/** Variants whose first frame races post-commit work; their frame is reported, not gated. */
const UNGATED_FRAME_FLOWS = new Set([
  "doc",
  "mention",
  "concurrent",
  "answer-question",
  "start-task",
  "ask-agent",
  "assign",
]);

/** Staged memories per flow with a `memoryApply` subtotal (product spec fixtures). */
const MEMORY_APPLY_FLOWS: Record<string, number> = {
  "accept-merge": 1,
  "accept-merge-memories": 10,
  "accept-merge-memories-200": 200,
};

/** The lower median. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return must(sorted[Math.floor((sorted.length - 1) / 2)], "median value");
}

/** `min / p50 / max` (p50: the lower median). */
function spread(values: number[]): string {
  return `${String(Math.min(...values))} / ${String(median(values))} / ${String(Math.max(...values))}`;
}

const BUCKET_ORDER = [
  "frame",
  "frameNoPublish",
  "delivery",
  "frame1",
  "frame2",
  "response",
  "admission",
  "accepted",
  "memoryApply",
  "settled",
  "toSettled",
  "due",
  "idle",
  "periodic",
  "teardown",
  "removalService",
  "total",
];

interface SweepRow {
  job: string;
  statements: number;
  transactions: number;
  checkouts: number;
}

const PUBLICATION_TAG = "publication";
export const MARKER_INSERT = /^\s*insert\s+into\s+"replica_publication_recoveries"/i;
export const MARKER_DELETE = /^\s*delete\s+from\s+"replica_publication_recoveries"/i;

function baselineMarkdown(rows: BaselineRow[], sweeps: Record<string, SweepRow[]>): string {
  const groups = new Map<string, BaselineRow[]>();
  for (const row of rows) {
    const key = `${row.flow}/${row.run}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const used = BUCKET_ORDER.filter((c) => rows.some((row) => row.buckets[c]));
  const titles: Record<string, string> = {
    toSettled: "frame+settled",
    frameNoPublish: "frame−publish",
  };
  const title = (c: string) => titles[c] ?? c;
  const cell = (list: BaselineCell[], withMedian = false) =>
    list.length
      ? `${range(
          list.map((c) => c.statements),
          withMedian,
        )} / ${range(list.map((c) => c.transactions))} · ${range(list.map((c) => c.checkouts))}`
      : "n/a";
  const lines = [
    "## Chat and product delivery",
    "",
    "Generated by `UNC_SQL_BUDGET_BASELINE=<this file> pnpm test:postgres-concurrency tests/concurrency/chat-sql-budget.postgres.test.ts tests/concurrency/product-sql-budget.postgres.test.ts`;",
    "runs accumulate in `<this file>.runs.jsonl`. Cells are `statements / transactions · checkouts`",
    "(transactions = BEGIN count, checkouts = pool connections), `min–max` over the runs; a varying",
    "`frame` cell adds its median statements. Checkpoints are gated by `sql-budgets.ts`; null pins are report-only.",
    "Mention frame/delivery include concurrent recovery and are report-only; its attempt-specific claim/fence path, combined and total remain hard gates.",
    "`frame`/`response`/`admission`/`accepted`/`frame+settled`/`total` include `auth` and run from the",
    "request start; `admission` counts only the request's own path (post-commit deliveries, effects and",
    "signal handlers it started are charged to `accepted` and later buckets). `idle` (due-job polls identical to a verified empty-database poll shape) is excluded from",
    "`total` and every other bucket; its cost is the idle sweeps below. `periodic` records claimed runtime-safety heartbeat work separately;",
    "`total` + `idle` + `periodic` partitions every recorded statement and checkout. `teardown` (task-closure",
    "stop/removal/notice work, by phase label) contributes to `total` but not request or due counts.",
    "`removalService` is the runtime service subset of `teardown`.",
    "Chat only: `frame−publish` is `frame` without the `post-commit publish` interleave (report-only);",
    "`delivery` is the statements labelled `delivery:*` within `frame` (the pre-read, the",
    "claim-admission transaction and the final fence).",
    "Budgets: `sql-budgets.ts`.",
    "",
    "`mention` frame: the flush order runs the joined agent's spawn before its first frame. The",
    "frame/settled split varies with when the spawn ACK lands relative to the concurrent publications",
    "and drains.",
    "",
    "`doc` settled — phase boundary: doc notice fence may land either side of settle. The document",
    "notice's final fence (BEGIN, the runtime gate lock) lands before or after the settle mark, so",
    "`settled` reaches 11 / 1 while `frame+settled` and `total` carry the cumulative cost.",
    "",
    "`accept-merge` and `accept` transactionally cancel their running validation round; the settlement notice to the",
    "closed coordinator resolves without a pending input, so no closure effect waits on the",
    "coordinator's review dream and the runs carry no rollbacks.",
    "",
    `| flow | run | runs | auth | ${used.map(title).join(" | ")} | rollbacks |`,
    `|---|---|---|---|${used.map(() => "---").join("|")}|---|`,
  ];
  for (const [, list] of groups) {
    const head = must(list.at(-1), "baseline group");
    const buckets = used.map((c) =>
      cell(
        list.flatMap((row) => (row.buckets[c] ? [row.buckets[c]] : [])),
        FRAME_BUCKETS.has(c),
      ),
    );
    lines.push(
      `| ${head.flow} | ${head.run} | ${String(list.length)} | ${cell(list.map((row) => row.auth))} | ${buckets.join(" | ")} | ${range(list.map((row) => row.buckets.total?.rollbacks ?? 0))} |`,
    );
  }
  lines.push(
    "",
    "### Chat: ungated frames",
    "",
    "In the racy variants the first frame is reported, not gated (`sql-budgets.ts`); their",
    "`frame+settled` and `total` carry the gates. `min / p50 / max` over the runs.",
    "",
    "| flow | run | checkpoint | statements | transactions |",
    "|---|---|---|---|---|",
  );
  for (const [, list] of groups) {
    const head = must(list.at(-1), "baseline group");
    if (!UNGATED_FRAME_FLOWS.has(head.flow)) continue;
    for (const c of FRAME_BUCKETS) {
      const cells = list.flatMap((row) => (row.buckets[c] ? [row.buckets[c]] : []));
      if (cells.length)
        lines.push(
          `| ${head.flow} | ${head.run} | ${c} | ${spread(cells.map((x) => x.statements))} | ${spread(cells.map((x) => x.transactions))} |`,
        );
    }
  }
  lines.push(
    "",
    "### Chat: publication groups",
    "",
    "Per run: recovery-marker INSERT / DELETE (one pair per commit's publication group), lazy",
    "INSERTs (prepared outside every transaction), the most INSERTs in one transaction, `browser`",
    "broadcasts, statements issued inside a publication group before the first frame, and",
    "publication-gate liveness timeouts (`SQL_BUDGETS.publication`). `min–max` over the runs.",
    "",
    "| flow | run | marker INSERT | marker DELETE | lazy INSERT | max INSERT per tx | broadcasts | publication before frame | gate timeouts |",
    "|---|---|---|---|---|---|---|---|---|",
  );
  for (const [, list] of groups) {
    const head = must(list.at(-1), "baseline group");
    const counts = list.flatMap((row) => (row.publication ? [row.publication] : []));
    if (!counts.length) continue;
    const col = (key: keyof PublicationCounts) => range(counts.map((c) => c[key]));
    lines.push(
      `| ${head.flow} | ${head.run} | ${col("markerInserts")} | ${col("markerDeletes")} | ${col("lazyInserts")} | ${col("maxInsertsPerTx")} | ${col("broadcasts")} | ${col("beforeFrame")} | ${col("gateTimeouts")} |`,
    );
  }
  lines.push(
    "",
    "### Lazy publication groups by source",
    "",
    "Groups per cold/warm run whose marker INSERT runs outside every transaction, by publisher, and the",
    "commit owner for each publisher (`LAZY_PUBLICATION_SOURCES`). One call publishing",
    "a list and a card signal, or a transcript event and its card, opens one group per signal.",
    "",
    "| flows | groups | source | owner |",
    "|---|---|---|---|",
    ...LAZY_PUBLICATION_SOURCES.map(
      (row) => `| ${row.flows} | ${String(row.groups)} | ${row.source} | ${row.owner} |`,
    ),
    "",
    "### Chat: top duplicates per bucket (last run)",
    "",
    "| flow | run | bucket | top duplicates |",
    "|---|---|---|---|",
  );
  for (const [, list] of groups) {
    const head = must(list.at(-1), "baseline group");
    for (const c of used) {
      const duplicates = head.buckets[c]?.duplicates;
      if (duplicates && duplicates !== "—")
        lines.push(`| ${head.flow} | ${head.run} | ${title(c)} | ${duplicates} |`);
    }
  }
  const applied = [...groups.values()].flatMap((list) => {
    const head = must(list.at(-1), "baseline group");
    const memories = MEMORY_APPLY_FLOWS[head.flow];
    const cells = list.flatMap((row) => (row.buckets.memoryApply ? [row.buckets.memoryApply] : []));
    return memories && head.run === "warm" && cells.length
      ? [
          {
            flow: head.flow,
            memories,
            statements: median(cells.map((c) => c.statements)),
            transactions: median(cells.map((c) => c.transactions)),
          },
        ]
      : [];
  });
  const one = applied.find((a) => a.memories === 1);
  if (applied.length) {
    lines.push(
      "",
      "### Product: memory application",
      "",
      "`memoryApply` is the Result memory application (`runResultMemoryApplication` inside the",
      "`result_document_apply` effect: analysis, publication units, settlement, links, index), a subset of",
      "`accepted`. `accept-merge` stages one memory without links; `accept-merge-memories` (report-only)",
      "stages 10, each linking to 3 shared memories; `accept-merge-memories-200` stages 200 (memory k links",
      "shared memories k, k+3 and k+7 of 10). Warm p50; per memory = growth over `accept-merge`.",
      "",
      "Production's 11,773-statement outlier (`socket-free-effects` trace `760cb664…`, 2026-10-30) is this",
      "path: one sweep publishing about 219 heads to the shared corpus through `publishTaskMemoryHeads`",
      "(219 stage settlements, 220 owner-task locks and retention re-arms, 208 index rewrites, 1,457",
      "single-row `memory_connections` inserts, 4,100 `memories` reads, 961 link-target `FOR KEY SHARE`",
      "locks, 219 graph-neighbour scans), about 54 statements per memory. For a Result acceptance it",
      "belongs to `memoryApply` within `accepted`/`frame+settled`; the trace does not record whether the",
      "effect was `result_document_apply` or `memory_stage_publish_direct`, which share the publication",
      "code. Publication is set-based per bounded unit (one stage lock, one destination read, one",
      "multi-row insert per table, one settlement UPDATE), so the 200-memory fixture models the outlier.",
      "",
      "| flow | memories | statements | transactions | per memory (statements / transactions) |",
      "|---|---|---|---|---|",
      ...applied.map(
        (a) =>
          `| ${a.flow} | ${String(a.memories)} | ${String(a.statements)} | ${String(a.transactions)} | ${
            one && a.memories > 1
              ? `${((a.statements - one.statements) / (a.memories - 1)).toFixed(1)} / ${((a.transactions - one.transactions) / (a.memories - 1)).toFixed(1)}`
              : "—"
          } |`,
      ),
    );
  }
  for (const [config, sweep] of Object.entries(sweeps).sort(([a], [b]) => a.localeCompare(b))) {
    const sum = (key: "statements" | "transactions" | "checkouts") =>
      String(sweep.reduce((n, row) => n + row[key], 0));
    lines.push(
      "",
      `### Idle sweep: ${config}`,
      "",
      "One poll of every due job this configuration registers, on an empty database; a drain step",
      "repeats it for each job with nothing to claim.",
      "",
      "| job | statements | transactions | checkouts |",
      "|---|---|---|---|",
      ...sweep.map(
        (row) =>
          `| ${row.job} | ${String(row.statements)} | ${String(row.transactions)} | ${String(row.checkouts)} |`,
      ),
      `| **sweep** | ${sum("statements")} | ${sum("transactions")} | ${sum("checkouts")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}
