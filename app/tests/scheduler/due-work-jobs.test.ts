import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { resetServerEnvCache } from "@/env/server";
import * as authExtensions from "@/server/auth/extensions";
import { ensureRegistration } from "@/server/unc-cloud/registration";
import { UNC_CLOUD_PATHS } from "@/server/unc-cloud/protocol";
import * as dueWorkModule from "@/server/scheduler/due-work";
import { dialectOf } from "@/server/db/compiled-sql";
import { deliveryClaimClass } from "@/server/integrations/routing/delivery-claim";
import { runTasklessExpiry, type TasklessExpiryEntry } from "@/server/scheduler/taskless-expiry";
import { EMAIL_OUTBOX_LEASE_MS } from "@/server/email/outbox";
import { PENDING_INPUT_CANCELLATION_LEASE_MS } from "@/server/engine/pending-input-cancellations";
import { HOOK_CLEANUP_CLAIM_MS } from "@/server/git/hook-cleanup";
import { WEBHOOK_CLAIM_LEASE_MS } from "@/server/git/webhook-deliveries";
import { WEBHOOK_RECOVERY_CLAIM_MS } from "@/server/git/webhook-delivery-recovery";
import {
  PROVIDER_DISPATCH_MARGIN_MS,
  SLACK_PROVIDER_CALL_MAX_MS,
} from "@/server/db/provider-dispatch-contract";
import {
  BINDING_WORK_LEASE_MS,
  SYSTEM_STEP_DISPATCH_CLAIM_TTL_MS,
} from "@/server/integrations/provider-sync-storage";
import { CANVAS_JOB_LEASE_MS } from "@/server/integrations/slack/due-work/canvas-lease";
import { FORGE_CI_LEASE_MS } from "@/server/integrations/forge/ci-settle";
import { RUNTIME_SIGNAL_RECEIPT_LEASE_MS } from "@/server/runtime/signal-receipt-retention";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import {
  slackBindingTeardownJob,
  slackInstallationTeardownJob,
  slackRosterScanJob,
} from "@/server/integrations/slack/due-work/housekeeping";
import { canvasSyncDrainJob } from "@/server/integrations/slack/due-work/canvas";
import { barrier } from "../helpers/postgres";
import { DEFAULT_POLL_GUARDRAIL_SETTINGS } from "@/lib/guardrails";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  accountIntegrations,
  agents,
  artifacts,
  events,
  externalFailureBlockedWork,
  externalFailureCauses,
  forgeTagConfirmations,
  githubAppInstallationReconciles,
  integrationInbox,
  ownerNotificationIntents,
  pendingInputCancellations,
  canvasSyncRequests,
  pollGuardrailEpisodes,
  providerEventReceipts,
  secrets,
  tasks,
  validationFindings,
  webhookDeliveries,
  uncCloudSync,
} from "@/server/db/schema";
import { armPollGuardrailRetention } from "@/server/engine/poll-guardrails";
import * as quiescenceNudges from "@/server/engine/quiescence-nudges";
import {
  createTaskQuiescenceJob,
  drainTaskQuiescenceJobs,
} from "@/server/engine/task-quiescence-job";
import {
  clearExternalFailureCauses,
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";
import { createExternalFailureUnblockSweepJob } from "@/server/external-failure/unblock-sweep";
import { claimWebhookDelivery } from "@/server/git/webhook-deliveries";
import { GitProviderError } from "@/server/git/errors";
import {
  forgeDueAdmission,
  forgeDueCall,
  gateForgeDueDemand,
  runForgeDueUnit,
} from "@/server/git/forge-retry";
import {
  claimDueRows,
  completeDueRow,
  executeDueWorkItem,
  registeredDueWorkJobs,
  registeredDueWorkPlanCases,
  runDueWorkJobBatch,
  startDueWorkRunner,
  type DueRowColumns,
} from "@/server/scheduler/due-work";
import {
  checkRuntimeSafety,
  createCiDemandTransferJob,
  createMergeabilityRecheckJob,
  createPrReconcileJob,
  createProjectWebhookReconcileJob,
  createUncCloudCapabilitiesJob,
  createProviderMergeBindingRepairJob,
  followupRepairColumns,
  notificationConditionColumns,
  nullRuntimeRepairColumns,
  ownerMaterializeColumns,
  pollRetentionColumns,
  PENDING_PLAN_CASES,
  prReconcileColumns,
  registerSchedulerDueWorkJobs,
  reviewNotifyColumns,
  runtimeSafetyColumns,
  taskConditionColumns,
  validationRepairColumns,
} from "@/server/scheduler/due-work-jobs";
import {
  armMergeabilityRecheck,
  armProviderMergeRepair,
  armTaskQuiescence,
} from "@/server/scheduler/due-work-producers";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "../helpers/assert";
import {
  createTestDatabase,
  destroyTestDatabase,
  instrumentPgliteStatements,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { raiseTestNotification } from "../helpers/notifications";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";

import {
  forgeCiHeadStates,
  gitPushRequests,
  hardDeletionRequests,
  integrationLoopSeedDemands,
  integrationLoopSeedStates,
  integrationOutbox,
  members,
  pendingAgentInputs,
  prReconciles,
  projectHookCleanups,
  projectHookReconciles,
  projectWebhookReconciles,
  projects,
  resultInputInvalidationIntents,
  runtimes,
  schedulerWakeups,
  taskEffects,
  taskStates,
  userNotifications,
} from "@/server/db/schema";
import {
  claimGitPushDeadlines,
  runClaimedGitPushDeadline,
} from "@/server/engine/git-push-requests";
import {
  armResultInputInvalidationIntent,
  claimResultInputInvalidationIntents,
  runClaimedResultInputInvalidationIntent,
} from "@/server/engine/results/input-invalidation-intents";
import { createProjectHookCleanupJob } from "@/server/git/github-app/project-cutover";
import { createForgeCiHeadJob } from "@/server/integrations/forge/ci-settle";
import {
  claimDueNotificationPushes,
  sendClaimedNotificationPush,
} from "@/server/notifications/push-sender";
import { hasRuntimeDueWork, isRuntimeQuiet, markRuntimeIdleIfQuiet } from "@/server/runtime/idle";
import {
  FORGE_CI_ELIGIBILITY_TTL_MS,
  isRepositoryRuntimeWaitable,
  repositoryEffectNotHeldSql,
  repositoryServingRuntimeSql,
  runtimeRepositoryDemandSql,
} from "@/server/runtime/repository-reach";
import {
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
} from "@/server/runtime/protocol";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runSocketFreeEffects } from "@/server/task-state/effects/dispatcher";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";

const now = new Date("2030-01-01T00:00:00Z");
const families: readonly { name: string; columns: DueRowColumns }[] = [
  { name: "followup", columns: followupRepairColumns },
  { name: "owner", columns: ownerMaterializeColumns },
  { name: "validation", columns: validationRepairColumns },
  { name: "review", columns: reviewNotifyColumns },
  { name: "task-condition", columns: taskConditionColumns },
  { name: "notification-condition", columns: notificationConditionColumns },
  { name: "retention", columns: pollRetentionColumns },
  { name: "runtime", columns: runtimeSafetyColumns },
  { name: "stranded", columns: nullRuntimeRepairColumns },
];
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let ids: Record<string, string | number>;
let unregister: (() => void) | undefined;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  ids = {};
});

async function seedRowFamilies() {
  const f = await scaffoldTask(db, { withWorker: false });
  const { runtimeId } = await createTestRuntime(db, { accountId: f.accountId });
  const result = await seedSubmittedResult(db, f.taskId, "Ready for review");
  const round = await seedValidationRound(db, f, {
    target: { targetKind: "result", ...result },
    passes: [
      {
        kind: "result",
        requestedRoleId: f.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh",
        isReverification: false,
        requesterKind: "system",
      },
    ],
  });
  const finding = await seedValidationFinding(db, f, {
    validationId: must(round.passes[0], "validation pass").id,
    decisions: [
      {
        decision: "needs_decision",
        actorKind: "coordinator",
        actorAgentId: f.coordinator.id,
        comment: "Owner decision required",
      },
    ],
  });
  const decisionId = must(finding.decisionIds[0], "finding decision");
  const eventId = ulid(),
    ownerId = ulid(),
    episodeId = ulid();
  await db.insert(events).values({
    id: eventId,
    taskId: f.taskId,
    eventType: "UserChat",
    source: "user",
    payload: {
      type: "UserChat",
      userId: f.userId,
      text: "Continue",
      followupIntent: { kind: "closed_success_followup", cycle: 1 },
    },
  });
  await db.insert(ownerNotificationIntents).values({
    id: ownerId,
    projectId: f.projectId,
    taskId: f.taskId,
    findingId: finding.findingId,
    decisionId,
    payload: {
      projectId: f.projectId,
      taskId: f.taskId,
      findingId: finding.findingId,
      decisionId,
      decision: "needs_decision",
      actorAgentId: f.coordinator.id,
    },
  });
  await db.insert(pollGuardrailEpisodes).values({
    id: episodeId,
    taskId: f.taskId,
    agentId: f.coordinator.id,
    audience: "coordinator",
    waitingReason: "question",
    turnIncarnationId: "test-turn",
    turnEpoch: 1,
    settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
    firstPollAt: new Date("2020-01-01"),
    lastPollAt: new Date("2020-01-01"),
    consecutivePolls: 8,
    endedAt: new Date("2020-01-01"),
    endReason: "interrupt_terminal",
  });
  const notification = await raiseTestNotification(db, f, { subjectRef: "todo:missing" });
  ids = {
    followup: eventId,
    owner: ownerId,
    validation: round.roundId,
    review: f.taskId,
    "task-condition": f.taskId,
    "notification-condition": notification.id,
    retention: episodeId,
    runtime: runtimeId,
    stranded: f.coordinator.id,
  };
  for (const family of families) await writeDeadline(family.columns, ids[family.name] ?? "", null);
  await db.update(agents).set({ strandedRepairAt: null }).where(eq(agents.taskId, f.taskId));
}
afterEach(async () => {
  vi.restoreAllMocks();
  unregister?.();
  unregister = undefined;
  await destroyTestDatabase(pglite);
});
async function writeDeadline(
  columns: DueRowColumns,
  id: string | number,
  date: Date | null,
  writer = db,
) {
  await writer.execute(
    sql`UPDATE ${columns.table} SET ${sql.identifier(columns.dueColumn.name)} = ${date}::timestamptz WHERE ${columns.idColumn} = ${id}`,
  );
}
async function metadata(columns: DueRowColumns, id: string | number) {
  const result = await db.execute<{
    due: string | null;
    token: string | null;
    expiry: string | null;
  }>(
    sql`SELECT ${columns.dueColumn} AS due, ${columns.claimTokenColumn} AS token, ${columns.claimUntilColumn} AS expiry FROM ${columns.table} WHERE ${columns.idColumn} = ${id}`,
  );
  return result.rows[0];
}

describe("B row-family leases", () => {
  beforeEach(seedRowFamilies);

  it.each(families)(
    "$name commits producer demand, recovers an expired claim and fences stale completion",
    async ({ name, columns }) => {
      const id = must(ids[name], "row id");
      await expect(
        db.transaction(async (tx) => {
          await tx.execute(
            sql`UPDATE ${columns.table} SET ${sql.identifier(columns.dueColumn.name)} = ${now}::timestamptz WHERE ${columns.idColumn} = ${id}`,
          );
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await metadata(columns, id))?.due).toBeNull();
      await writeDeadline(columns, id, now);
      expect(await claimDueRows(db, { ...columns, now, limit: 1 })).toHaveLength(1);
      const first = must((await metadata(columns, id))?.token, "first token");
      expect(await claimDueRows(db, { ...columns, now, limit: 1 })).toEqual([]);
      const later = new Date(now.getTime() + 61_000);
      expect(await claimDueRows(db, { ...columns, now: later, limit: 1 })).toEqual([]);
      expect(
        await claimDueRows(db, { ...columns, now: new Date(later.getTime() + 1000), limit: 1 }),
      ).toHaveLength(1);
      const current = must((await metadata(columns, id))?.token, "replacement token");
      expect(current).not.toBe(first);
      expect(
        await completeDueRow(db, { ...columns, id, token: first, nextDueAt: null, now: later }),
      ).toBe(false);
      await writeDeadline(columns, id, later);
      expect(
        await completeDueRow(db, {
          ...columns,
          id,
          token: current,
          nextDueAt: new Date(later.getTime() + 5000),
          now: later,
        }),
      ).toBe(true);
      const completed = must(await metadata(columns, id), "completed metadata");
      expect(new Date(must(completed.due, "producer demand"))).toEqual(later);
      expect(completed.token).toBeNull();
      expect(completed.expiry).toBeNull();
    },
  );

  it("catalogs gated jobs without starting the runner", () => {
    unregister = registerSchedulerDueWorkJobs(db, { includePlanCatalog: true });
    const cases = registeredDueWorkPlanCases();
    const names = registeredDueWorkJobs();
    expect(names).toContain("taskless-expiry");
    expect(names).not.toContain("email-outbox-retention");
    expect(names).toContain("slack-canvas-sync-drain");
    expect(names).toContain("telemetry-heartbeat");
    expect(
      names.filter((name) => !cases.some(({ key }) => key.startsWith(`${name}:`))).sort(),
    ).toEqual([...PENDING_PLAN_CASES].sort());
    expect(new Set(cases.map(({ key }) => key)).size).toBe(cases.length);
  });

  it("registers every socket-free job and the runner releases its claims", async () => {
    const previous = registerSchedulerDueWorkJobs(db);
    unregister = registerSchedulerDueWorkJobs(db);
    previous();
    expect(registeredDueWorkJobs().filter((name) => !name.startsWith("slack-"))).toEqual([
      "forge-pinned-direct",
      "forge-pinned-facts",
      "forge-pinned-reservations",
      "forge-pinned-tags",
      "forge-pinned-ciWake",
      "forge-pinned-ciLeaseWake",
      "forge-pinned-ci",
      "forge-pinned-ciLease",
      "forge-pinned-parked",
      "forge-pinned-delivery",
      "forge-pinned-deliveryLease",
      "forge-pinned-retention",
      "mcp-config-delivery",
      "mcp-oauth-refresh-replay",
      "account-key-reseal",
      "project-quota-policy-publication",
      "pat-host-retirement",
      "integration-schedule-tick",
      "integration-inbox-delivery",
      "integration-decision-group",
      "staged-forge-inbox-delivery",
      "integration-remote-forge-loop-seeds",
      "integration-loop-seeds",
      "integration-outbox-dispatch",
      "integration-channel-status-refresh",
      "integration-channel-rebind",
      "integration-outbox-reconcile",
      "staged-forge-outbox-dispatch",
      "staged-forge-outbox-reconcile",
      "integration-delivery-failures",
      "integration-mailbox-drain",
      "staged-forge-mailbox",
      "file-storage-maintenance",
      "followup-recovery",
      "goalie-owner-intents",
      "obsolete-validation-round-repair",
      "task-handoff-return",
      "review-ready-notification",
      "task-notification-conditions",
      "notification-subject-conditions",
      "poll-guardrail-history-retention",
      "runtime-safety-check",
      "null-runtime-stranded-repair",
      "socket-free-effects",
      "closed-task-pending-input-orphans",
      "recycle-wedged-cleanup-repair",
      "released-result-publication-repair",
      "effect-lease-recovery",
      "runtime-connection-lease-expiry",
      "stranded-spawn-failed-reconcile",
      "routed-task-auto-start",
      "web-push",
      "email-outbox",
      "external-failure-unblock-sweep",
      "task-quiescence",
      "fork-spawn-reissue",
      "fork-slot-admission",
      "remote-hook-journal",
      "remote-app-permission-refresh",
      "github-app-installation-reconcile",
      "remote-hook-change-consumer",
      "remote-hook-reconcile",
      "remote-hook-cleanup",
      "remote-hook-cleanup-expiry",
      "hard-deletion-completion",
      "result-input-invalidation",
      "git-push-deadline",
    ]);
    for (const family of families)
      await writeDeadline(family.columns, must(ids[family.name], "id"), now);
    const errors: string[] = [];
    const runner = startDueWorkRunner(db, {
      now: () => now,
      onError: (name, error) => errors.push(`${name}: ${error.message}`),
    });
    await runner.stop();
    expect(errors).toEqual([]);
    for (const family of families) {
      const row = await metadata(family.columns, must(ids[family.name], "id"));
      expect(row?.token ?? null, family.name).toBeNull();
    }
    expect(await metadata(pollRetentionColumns, must(ids.retention, "history"))).toBeUndefined();
    expect(
      (await metadata(runtimeSafetyColumns, must(ids.runtime, "runtime")))?.due,
    ).not.toBeNull();
    expect(
      (
        await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, String(ids.review)))
      )[0]?.reviewNotifyClaimToken,
    ).toBeNull();
  });
});

describe("generic claim eligibility", () => {
  const queue = pgTable("due_claim_semantics", {
    id: text().primaryKey(),
    due: timestamp({ withTimezone: true, mode: "date" }),
    token: text(),
    expiry: timestamp({ withTimezone: true, mode: "date" }),
    attempts: integer().notNull(),
    retry: timestamp({ withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    gaveUp: timestamp("gave_up", { withTimezone: true, mode: "date" }),
  });
  const columns = {
    table: queue,
    idColumn: queue.id,
    dueColumn: queue.due,
    claimTokenColumn: queue.token,
    claimUntilColumn: queue.expiry,
    retryAttemptsColumn: queue.attempts,
    retryNotBeforeColumn: queue.retry,
    retryLastErrorColumn: queue.lastError,
    retryGaveUpAtColumn: queue.gaveUp,
    rowLock: "no key update",
  } satisfies DueRowColumns<typeof queue>;

  it.each(["compiled", "ad hoc"] as const)(
    "%s claims merge the two eligibility arms in priority order without duplicates",
    async (kind) =>
      db.transaction(async (tx) => {
        const past = new Date(now.getTime() - 1000);
        const future = new Date(now.getTime() + 1000);
        await tx.execute(sql`CREATE TEMP TABLE due_claim_semantics (
        id text PRIMARY KEY, due timestamptz, token text, expiry timestamptz,
        attempts int NOT NULL DEFAULT 0, retry timestamptz, last_error text, gave_up timestamptz
      ) ON COMMIT DROP`);
        await tx.insert(queue).values([
          {
            id: "expired-null",
            due: null,
            token: "old",
            expiry: past,
            retry: future,
            gaveUp: past,
            attempts: 1,
          },
          { id: "overlap", due: past, token: null, expiry: past, attempts: 0 },
          { id: "fresh-b", due: now, attempts: 0 },
          { id: "fresh-a", due: now, attempts: 0 },
          {
            id: "expired-future",
            due: future,
            token: "old",
            expiry: past,
            retry: future,
            gaveUp: past,
            attempts: 1,
          },
          { id: "lease-at-boundary", due: past, token: "old", expiry: now, attempts: 1 },
          { id: "token-without-expiry", due: past, token: "old", attempts: 1 },
          { id: "retry-delayed", due: past, retry: future, attempts: 1 },
          { id: "gave-up", due: past, gaveUp: past, attempts: 1 },
          { id: "not-yet-due", due: future, attempts: 0 },
          { id: "ineligible-extra", expiry: past, attempts: 1 },
        ]);
        const extraPredicate = sql`${queue.id} <> 'ineligible-extra'`;
        const options = { ...columns, limit: 10, extraPredicate };
        const statement =
          kind === "compiled"
            ? dueWorkModule
                .defineDueClaim({ ...options, name: "eligibility-fixture" })
                .query(tx, { at: now, limit: options.limit })
            : dueWorkModule.claimDueRowsQuery({ ...options, now });
        const { rows } = await tx.execute<{ id: string; expired: boolean | null }>(statement);
        expect(rows.map(({ id, expired }) => [id, expired])).toEqual([
          ["expired-null", true],
          ["overlap", true],
          ["fresh-a", null],
          ["fresh-b", null],
          ["expired-future", true],
        ]);
      }),
  );
});

it("keeps registered expiry-path leases under the 30-minute allowance", () => {
  expect(
    Math.max(
      dueWorkModule.DUE_WORK_LEASE_MS,
      EMAIL_OUTBOX_LEASE_MS,
      PENDING_INPUT_CANCELLATION_LEASE_MS,
      HOOK_CLEANUP_CLAIM_MS,
      WEBHOOK_CLAIM_LEASE_MS,
      WEBHOOK_RECOVERY_CLAIM_MS,
      SLACK_PROVIDER_CALL_MAX_MS + PROVIDER_DISPATCH_MARGIN_MS,
      BINDING_WORK_LEASE_MS,
      SYSTEM_STEP_DISPATCH_CLAIM_TTL_MS,
      CANVAS_JOB_LEASE_MS,
      FORGE_CI_LEASE_MS,
      RUNTIME_SIGNAL_RECEIPT_LEASE_MS,
    ),
  ).toBeLessThan(30 * 60_000);
});

describe("taskless expiry framework", () => {
  it("expires a canceled input with no claim or a lapsed claim, plus host-owned sync demand", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const now = new Date("2026-10-01T00:00:00Z");
      const createdAt = new Date(now.getTime() - 24 * 3600_000);
      await db.insert(pendingInputCancellations).values(
        (["unclaimed", "stale", "live"] as const).map((id) => ({
          id,
          agentId: 1,
          runtimeId: "retired-runtime",
          spawnIncarnationId: "previous-spawn",
          deliveryAttemptId: id,
          createdAt,
          ...(id === "unclaimed"
            ? {}
            : {
                claimToken: id,
                claimUntil: id === "stale" ? createdAt : new Date(now.getTime() + 60_000),
              }),
        })),
      );
      await db.insert(canvasSyncRequests).values({
        projectId: "project",
        documentId: "document",
        hostTaskId: "task",
        reason: "mention",
        createdAt,
      });
      expect(
        await runTasklessExpiry(db, {
          tables: ["pending_input_cancellations", "canvas_sync_requests"],
          now,
        }),
      ).toMatchObject({
        byTable: { pending_input_cancellations: 2, canvas_sync_requests: 1 },
      });
      expect(
        await db.select({ id: pendingInputCancellations.id }).from(pendingInputCancellations),
      ).toEqual([{ id: "live" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records abandoned hooks after their dispatch lease, and marks expired seed targets dirty", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const now = new Date("2026-10-01T00:00:00Z");
      const createdAt = new Date(now.getTime() - 24 * 3600_000);
      const lease = new Date(now.getTime() + 60_000);
      await db.insert(hardDeletionRequests).values({
        id: fixture.projectId,
        projectId: fixture.projectId,
        accountId: fixture.accountId,
        kind: "project",
      });
      await db.insert(projectHookCleanups).values({
        id: "expired-hook",
        accountId: fixture.accountId,
        projectId: fixture.projectId,
        deletionRequestId: fixture.projectId,
        repoUrl: "https://github.com/o/r",
        provider: "github",
        hookId: "old-hook",
        providerDispatchStartedAt: now,
        providerDispatchLeaseUntil: lease,
        createdAt,
      });
      const target = { projectId: fixture.projectId, provider: "github", connectionKey: "seeds" };
      await db
        .insert(integrationLoopSeedStates)
        .values({ ...target, catalogVersion: 3, schemaVersion: 1 });
      await db.insert(integrationLoopSeedDemands).values({ ...target, createdAt });
      expect(
        await runTasklessExpiry(db, {
          tables: ["project_hook_cleanups", "integration_loop_seed_demands"],
          now,
        }),
      ).toMatchObject({ byTable: { project_hook_cleanups: 0, integration_loop_seed_demands: 1 } });
      expect(await db.select().from(integrationLoopSeedStates)).toMatchObject([
        { schemaVersion: 0, catalogVersion: 0 },
      ]);
      expect(
        await runTasklessExpiry(db, {
          tables: ["project_hook_cleanups"],
          now: new Date(lease.getTime() + 1),
        }),
      ).toMatchObject({ deleted: 1 });
      expect(await db.select().from(hardDeletionRequests)).toMatchObject([
        {
          abandonedHooks: [{ hookId: "old-hook", reason: "hook_cleanup_expired" }],
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  const victims = pgTable("taskless_expiry_fixture", {
    owner: text("owner"),
    scope: text("scope").notNull(),
    id: text("id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
  });
  const entry = {
    table: victims,
    keyColumns: [victims.scope, victims.id],
    createdColumn: victims.createdAt,
    ownerFree: sql`${victims.owner} IS NULL`,
    leaseColumns: [victims.leaseUntil],
  } satisfies TasklessExpiryEntry;

  beforeEach(async () => {
    await db.execute(sql`DROP TABLE IF EXISTS pg_temp.taskless_expiry_fixture`);
    await db.execute(sql`CREATE TEMP TABLE taskless_expiry_fixture (
      owner text, scope text, id text, created_at timestamptz NOT NULL, lease_until timestamptz,
      PRIMARY KEY (scope, id)
    )`);
  });

  it("deletes only old owner-free rows without a live lease, including the cutoff boundary", async () => {
    await db.execute(sql`INSERT INTO taskless_expiry_fixture VALUES
      (NULL, 'a', 'ready', '2029-12-31T01:00:00Z', NULL),
      (NULL, 'b', 'ready', '2029-12-31T01:00:00Z', '2029-12-31T23:59:59Z'),
      (NULL, 'c', 'young', '2029-12-31T01:00:00.000001Z', NULL),
      ('task', 'd', 'owned', '2029-12-31T01:00:00Z', NULL),
      (NULL, 'e', 'leased', '2029-12-31T01:00:00Z', '2030-01-01T00:05:00Z')`);

    await expect(runTasklessExpiry(db, { tables: [entry], now })).resolves.toEqual({
      deleted: 2,
      byTable: { taskless_expiry_fixture: 2 },
    });
    expect(
      (await db.select({ id: victims.id }).from(victims).orderBy(victims.scope)).map(
        ({ id }) => id,
      ),
    ).toEqual(["young", "owned", "leased"]);
  });

  it("pages beyond a full batch of inspectable but pinned custom candidates", async () => {
    await db.execute(sql`INSERT INTO taskless_expiry_fixture (scope, id, created_at)
      SELECT 'a', n::text, '2029-12-31T00:30:00.000001Z'::timestamptz
      FROM generate_series(1, 500) n
      UNION ALL
      SELECT 'b', 'ready', '2029-12-31T00:30:00.000001Z'::timestamptz`);
    const custom = {
      ...entry,
      handler: async (_tx, candidate, guards) =>
        candidate.keys[0] === "b" && (await guards.lock()) && guards.delete(),
    } satisfies TasklessExpiryEntry;
    expect((await runTasklessExpiry(db, { tables: [custom], now })).deleted).toBe(1);
    const { rows } = await db.execute<{ count: number }>(sql`SELECT count(*)::int AS count
      FROM taskless_expiry_fixture WHERE scope = 'a'`);
    expect(rows[0]?.count).toBe(500);
  });
});

describe("compiled due claims", () => {
  it("every registered job's generic claim runs through its compiled DueClaim", async () => {
    unregister = registerSchedulerDueWorkJobs(db, {
      includeRetention: true,
      includeBackgroundRefresh: true,
    });
    const query = vi.spyOn(dueWorkModule.DueClaim.prototype, "query");
    const deliveryQuery = vi.spyOn(deliveryClaimClass().prototype, "query");
    const render = vi.spyOn(dialectOf(db), "sqlToQuery");
    const uncompiled: string[] = [];
    const claiming: string[] = [];
    try {
      for (const name of registeredDueWorkJobs()) {
        query.mockClear();
        deliveryQuery.mockClear();
        render.mockClear();
        await runDueWorkJobBatch(db, name).catch(() => undefined);
        const claimed = render.mock.results.some(
          (result) =>
            typeof (result.value as { sql?: string } | undefined)?.sql === "string" &&
            (result.value as { sql: string }).sql.includes("candidates AS MATERIALIZED"),
        );
        if (!claimed) continue;
        claiming.push(name);
        const expected =
          name === "integration-inbox-delivery" || name === "staged-forge-inbox-delivery"
            ? deliveryQuery
            : query;
        if (expected.mock.calls.length === 0) uncompiled.push(name);
      }
    } finally {
      query.mockRestore();
      deliveryQuery.mockRestore();
      render.mockRestore();
    }
    expect(claiming).toEqual(
      expect.arrayContaining([
        "email-outbox",
        "mcp-config-delivery",
        "account-key-reseal",
        "project-quota-policy-publication",
        "integration-inbox-delivery",
        "staged-forge-inbox-delivery",
        "integration-decision-group",
        "integration-mailbox-drain",
        "staged-forge-mailbox",
        "task-quiescence",
        "fork-spawn-reissue",
        "fork-slot-admission",
        "github-app-installation-reconcile",
        "hard-deletion-completion",
      ]),
    );
    expect(uncompiled).toEqual([]);
  });

  it("Slack housekeeping and canvas jobs claim through a compiled DueClaim", async () => {
    const query = vi.spyOn(dueWorkModule.DueClaim.prototype, "query");
    try {
      for (const job of [
        slackRosterScanJob(db),
        slackBindingTeardownJob(db),
        slackInstallationTeardownJob(db),
        canvasSyncDrainJob(db),
      ]) {
        query.mockClear();
        await job.claim(db, { limit: 1 });
        expect(
          query.mock.contexts.map((claim) =>
            claim instanceof dueWorkModule.DueClaim ? claim.definition.name : null,
          ),
          job.name,
        ).toEqual([job.name]);
      }
    } finally {
      query.mockRestore();
    }
  });
});

describe("B jobs with existing non-null deadlines", () => {
  beforeEach(seedRowFamilies);

  it("invalidation producer rolls back its deadline and a replaced token cannot consume the intent", async () => {
    const task = must((await db.select().from(tasks))[0], "task");
    const produce = (rollback: boolean) =>
      db.transaction(async (tx) => {
        const id = await armResultInputInvalidationIntent(tx, {
          source: "action_receipt",
          projectId: task.projectId,
          taskId: task.id,
          receiptId: "test-receipt",
        });
        if (rollback) throw new Error("rollback");
        return id;
      });
    await expect(produce(true)).rejects.toThrow("rollback");
    expect(await db.select().from(resultInputInvalidationIntents)).toEqual([]);
    const id = must(await produce(false), "intent");
    expect((await db.select().from(resultInputInvalidationIntents))[0]?.availableAt).toBeInstanceOf(
      Date,
    );
    const old = must(
      (await claimResultInputInvalidationIntents(db, { limit: 1, now }))[0],
      "claim",
    );
    const later = new Date(now.getTime() + 61_000);
    const current = must(
      (await claimResultInputInvalidationIntents(db, { limit: 1, now: later }))[0],
      "new claim",
    );
    await runClaimedResultInputInvalidationIntent(db, old);
    expect(
      (
        await db
          .select()
          .from(resultInputInvalidationIntents)
          .where(eq(resultInputInvalidationIntents.id, id))
      )[0]?.consumedAt,
    ).toBeNull();
    await runClaimedResultInputInvalidationIntent(db, current);
    expect(
      (
        await db
          .select()
          .from(resultInputInvalidationIntents)
          .where(eq(resultInputInvalidationIntents.id, id))
      )[0],
    ).toMatchObject({ consumedAt: later, claimToken: null, claimUntil: null });
  });

  it("git deadline survives claims and only the latest token settles it", async () => {
    const task = must((await db.select().from(tasks))[0], "task");
    const agent = must((await db.select().from(agents))[0], "agent");
    const id = ulid();
    await db.transaction((tx) =>
      tx.insert(gitPushRequests).values({
        id,
        taskId: task.id,
        projectId: task.projectId,
        coordinatorAgentId: agent.id,
        runtimeId: String(ids.runtime),
        repoUrl: "https://example.test/repo.git",
        gitProvider: "github",
        defaultBranch: "main",
        branch: "task/test",
        origin: "manual",
        timeoutSeconds: 30,
        deadlineAt: now,
      }),
    );
    const old = must((await claimGitPushDeadlines(db, { limit: 1, now }))[0], "push claim");
    expect(old.row.deadlineAt).toEqual(now);
    const later = new Date(now.getTime() + 61_000);
    const current = must(
      (await claimGitPushDeadlines(db, { limit: 1, now: later }))[0],
      "replacement push claim",
    );
    await runClaimedGitPushDeadline(db, old);
    expect((await db.select().from(gitPushRequests))[0]?.state).toBe("dispatching");
    await runClaimedGitPushDeadline(db, current);
    expect((await db.select().from(gitPushRequests))[0]).toMatchObject({
      state: "failed",
      completedAt: later,
      deadlineClaimToken: null,
      deadlineClaimUntil: null,
    });
  });

  it("push sender resolves the current episode using the injected lease clock", async () => {
    const id = String(ids["notification-condition"]);
    await db.update(userNotifications).set({ pushDueAt: now }).where(eq(userNotifications.id, id));
    const old = must((await claimDueNotificationPushes(db, { limit: 1, now }))[0], "push");
    const later = new Date(now.getTime() + 61_000);
    expect(await claimDueNotificationPushes(db, { limit: 1, now: later })).toEqual([]);
    const retryAt = new Date(later.getTime() + 1000);
    const current = must(
      (await claimDueNotificationPushes(db, { limit: 1, now: retryAt }))[0],
      "replacement push",
    );
    await sendClaimedNotificationPush(db, old);
    expect(
      (await db.select().from(userNotifications).where(eq(userNotifications.id, id)))[0]?.state,
    ).toBe("pending");
    await sendClaimedNotificationPush(db, current);
    expect(
      (await db.select().from(userNotifications).where(eq(userNotifications.id, id)))[0],
    ).toMatchObject({ state: "resolved", pushClaimToken: null, pushClaimedUntil: null });
  });

  it("a socket-free runner effect consumes the lease already claimed by the job", async () => {
    const task = must((await db.select().from(taskStates))[0], "task");
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: task.taskId,
      originCycle: task.cycle,
      effectKind: "provider_merge_reconcile",
      target: task.taskId,
      payload: {},
      availableAt: now,
    });
    const claimed = await claimEffects(db, { limit: 1, lane: "db", effectIds: [id], now });
    expect(claimed).toHaveLength(1);
    let invoked = 0;
    const outcome = await runSocketFreeEffects(db, {
      claimedEffects: claimed,
      now,
      handlers: {
        ...EFFECT_HANDLERS,
        provider_merge_reconcile: () => {
          invoked++;
          return Promise.resolve({ outcome: "succeeded" });
        },
      },
    });
    expect(invoked).toBe(1);
    expect(outcome.completed).toBe(1);
    expect((await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0]).toMatchObject({
      state: "succeeded",
      leaseToken: null,
    });
  });

  it("expired effect reconciliation reads the current transaction handle", async () => {
    const task = must((await db.select().from(taskStates))[0], "task");
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: task.taskId,
      originCycle: task.cycle,
      effectKind: "runtime_stop",
      target: String(ids.stranded),
      payload: {},
      state: "leased",
      leaseToken: "expired-token",
      leaseExpiresAt: new Date(now.getTime() - 1),
      attemptState: "dispatched",
      runtimeId: String(ids.runtime),
      agentId: String(ids.stranded),
      executionGeneration: 1,
    });
    let invoked = false;
    const outcome = await sweepExpiredLeases(db, {
      limit: 1,
      now,
      reconciliationProvider: async (tx) => {
        expect(tx).not.toBe(db);
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, Number(ids.stranded)));
        invoked = true;
        return { status: "unavailable" };
      },
    });
    expect(invoked).toBe(true);
    expect(outcome.inspected).toBe(1);
    expect(outcome.ambiguous).toBe(1);
  });
});

describe("B job execution", () => {
  beforeEach(seedRowFamilies);

  it("null-runtime repair persists the exact grace deadline and ignores a replaced recycle incarnation", async () => {
    const id = Number(ids.stranded);
    await db
      .update(agents)
      .set({
        pid: null,
        runtimeId: null,
        strandedRepairAt: now,
        intentionalStopAt: new Date(now.getTime() - 60_000),
      })
      .where(eq(agents.id, id));
    unregister = registerSchedulerDueWorkJobs(db);
    let runner = startDueWorkRunner(db, { now: () => now });
    await runner.stop();
    expect(
      new Date(must((await metadata(nullRuntimeRepairColumns, id))?.due, "grace due")),
    ).toEqual(new Date(now.getTime() + 4 * 60_000));
    await db
      .update(agents)
      .set({
        intentionalStopAt: null,
        validatorRecycleStopConfirmedAt: new Date(now.getTime() - 600_000),
        validatorRecycleToken: `validator:${id}:recycle:0`,
        executionGeneration: 1,
        runningSince: now,
        strandedRepairAt: now,
      })
      .where(eq(agents.id, id));
    runner = startDueWorkRunner(db, { now: () => now });
    await runner.stop();
    expect((await metadata(nullRuntimeRepairColumns, id))?.due).toBeNull();
    expect((await db.select().from(agents).where(eq(agents.id, id)))[0]?.state).toBe("working");
  });

  it("ending history arms overflow immediately and retains the newest hundred until their age deadline", async () => {
    const taskId = String(ids.review),
      agentId = Number(ids.stranded);
    await db.delete(pollGuardrailEpisodes);
    const rows: (typeof pollGuardrailEpisodes.$inferInsert)[] = Array.from(
      { length: 101 },
      (_, index) => ({
        id: `history-${index}`,
        taskId,
        agentId,
        audience: "coordinator",
        turnIncarnationId: "turn",
        turnEpoch: 1,
        settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
        firstPollAt: now,
        lastPollAt: now,
        consecutivePolls: 8,
        endedAt: new Date(now.getTime() - index * 1000),
        endReason: "interrupt_terminal",
      }),
    );
    await db.transaction(async (tx) => {
      await tx.insert(pollGuardrailEpisodes).values(rows);
      await armPollGuardrailRetention(tx, agentId, now);
    });
    const old = must(
      (
        await db
          .select()
          .from(pollGuardrailEpisodes)
          .where(eq(pollGuardrailEpisodes.id, "history-100"))
      )[0],
      "overflow",
    );
    const recent = must(
      (
        await db
          .select()
          .from(pollGuardrailEpisodes)
          .where(eq(pollGuardrailEpisodes.id, "history-0"))
      )[0],
      "recent",
    );
    expect(old.retentionDueAt).toEqual(now);
    expect(recent.retentionDueAt).toEqual(new Date(now.getTime() + 30 * 86_400_000));
  });
});

describe("item 4 dispositions", () => {
  beforeEach(seedRowFamilies);

  const runOwner = async (at: Date) => {
    unregister ??= registerSchedulerDueWorkJobs(db);
    return (await runDueWorkJobBatch(db, "goalie-owner-intents", { now: at, limit: 1 })).claimed;
  };
  const owner = async () =>
    must((await db.select().from(ownerNotificationIntents))[0], "owner intent");

  it("settles a legacy regular-task intent on its first claim", async () => {
    await db.update(ownerNotificationIntents).set({ materializeAt: now });
    expect(await runOwner(now)).toBe(1);
    expect(await owner()).toMatchObject({
      consumedAt: now,
      materializeAt: null,
      settlementReason: "not_goal_child",
      materializeRetryAttempts: 0,
    });
    expect(await runOwner(new Date(now.getTime() + 1000))).toBe(0);
  });

  it("settles owner exhaustion during expired-lease recovery", async () => {
    const deadline = new Date(now.getTime() + 24 * 60 * 60_000);
    await db.update(ownerNotificationIntents).set({
      materializeAt: null,
      materializeRetryAttempts: 2,
      materializeRetryFirstFailedAt: now,
      materializeClaimToken: "expired-owner",
      materializeClaimUntil: new Date(now.getTime() + 60_000),
    });
    expect(await runOwner(deadline)).toBe(0);
    expect(await owner()).toMatchObject({
      consumedAt: deadline,
      materializeAt: null,
      settlementReason: "retry_exhausted_24h",
      materializeRetryGaveUpAt: deadline,
      materializeClaimToken: null,
    });
  });

  it("backs off missing goalie delivery and settles at the 24-hour claim boundary", async () => {
    const intent = await owner();
    const task = must(
      (await db.select().from(tasks).where(eq(tasks.id, intent.taskId)))[0],
      "child",
    );
    const project = must(
      (await db.select().from(projects).where(eq(projects.id, task.projectId)))[0],
      "project",
    );
    const goal = await scaffoldTask(db, {
      accountId: project.accountId,
      userId: must(
        (await db.select().from(members).where(eq(members.organizationId, project.accountId)))[0],
        "member",
      ).userId,
      withWorker: false,
      taskNumber: 2,
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: task.projectId });
    await updateTaskPolicy(db, task.id, { goalTaskId: goal.taskId, relatedTaskId: goal.taskId });
    await db
      .update(agents)
      .set({ wireName: "absent-goalie" })
      .where(eq(agents.id, goal.coordinator.id));
    await db
      .update(validationFindings)
      .set({ decisionStatus: "pending" })
      .where(eq(validationFindings.id, intent.findingId));
    await db.update(ownerNotificationIntents).set({ materializeAt: now });
    expect(await runOwner(now)).toBe(1);
    expect(await owner()).toMatchObject({
      consumedAt: null,
      materializeRetryAttempts: 1,
      materializeRetryFirstFailedAt: now,
      materializeAt: new Date(now.getTime() + 1000),
    });
    expect(await runOwner(new Date(now.getTime() + 999))).toBe(0);
    expect(await runOwner(new Date(now.getTime() + 1000))).toBe(1);
    expect(await owner()).toMatchObject({
      materializeRetryAttempts: 2,
      materializeRetryFirstFailedAt: now,
      materializeAt: new Date(now.getTime() + 3000),
    });
    const deadline = new Date(now.getTime() + 24 * 60 * 60_000);
    expect(await runOwner(deadline)).toBe(0);
    expect(await owner()).toMatchObject({
      consumedAt: deadline,
      materializeAt: null,
      settlementReason: "retry_exhausted_24h",
      materializeRetryGaveUpAt: deadline,
    });
  });

  it("backs off protected null-runtime repair without touching its spawn owner", async () => {
    const agent = must(
      (
        await db
          .select()
          .from(agents)
          .where(eq(agents.id, Number(ids.stranded)))
      )[0],
      "agent",
    );
    await db
      .update(agents)
      .set({ intentionalStopAt: new Date(now.getTime() - 300_001), strandedRepairAt: now })
      .where(eq(agents.id, agent.id));
    const effectId = ulid();
    await db.insert(taskEffects).values({
      id: effectId,
      taskId: agent.taskId,
      effectKind: "agent_spawn_request",
      target: `${String(agent.id)}:${String(agent.executionGeneration)}`,
      agentId: String(agent.id),
      originCycle: 1,
      payload: {},
      state: "pending",
    });
    unregister = registerSchedulerDueWorkJobs(db);
    expect(
      (await runDueWorkJobBatch(db, "null-runtime-stranded-repair", { now, limit: 1 })).claimed,
    ).toBe(1);
    expect((await db.select().from(agents).where(eq(agents.id, agent.id)))[0]).toMatchObject({
      state: agent.state,
      strandedRepairRetryAttempts: 1,
      strandedRepairAt: new Date(now.getTime() + 1000),
    });
    expect(
      (
        await runDueWorkJobBatch(db, "null-runtime-stranded-repair", {
          now: new Date(now.getTime() + 999),
          limit: 1,
        })
      ).claimed,
    ).toBe(0);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
    ).toBe("pending");
  });
});

describe("runtime safety actionability", () => {
  it("renders the database clock without now and binds the injected clock with it", async () => {
    await seedSchedulerRuntime(db, "safety-clock");
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    const safetyStatements = () =>
      counter.queries
        .map((query) => query.sql)
        .filter((text) => /from "runtimes" where "runtimes"."id" = \$1/i.test(text));
    try {
      const at = new Date("2030-01-01T00:00:00Z");
      for (const clock of [undefined, at, undefined, at]) {
        counter.reset();
        await checkRuntimeSafety(db, "safety-clock", clock);
        const [arms, service] = safetyStatements();
        expect(arms && service).toBeTruthy();
        for (const text of [arms ?? "", service ?? ""]) {
          if (clock === undefined) {
            expect(text).toMatch(/<= now\(\)/);
            expect(text).not.toMatch(/\$\d+::timestamptz/);
          } else {
            expect(text).toMatch(/<= \$\d+::timestamptz/);
            expect(text).not.toMatch(/now\(\)/);
          }
        }
      }
    } finally {
      restore();
    }
  });

  it.each([
    { kind: "history", wake: false },
    { kind: "live", wake: true },
    { kind: "retry", wake: true },
    { kind: "paused-retry", wake: true },
    { kind: "goal-retry", wake: true },
    { kind: "closed-window", wake: true },
    { kind: "halted", wake: true },
    { kind: "retry-future", wake: false },
    { kind: "retry-retired", wake: false },
    { kind: "retry-invalidated", wake: false },
    { kind: "retry-nudge", wake: false },
    { kind: "retry-quota-disabled", wake: false },
    { kind: "retry-overloaded-disabled", wake: true },
    { kind: "closed-task", wake: false },
    { kind: "repair", wake: true },
    { kind: "repair-gave-up", wake: false },
    { kind: "repair-backoff", wake: false },
    { kind: "repair-grace", wake: false },
    { kind: "recycle-backoff", wake: true },
    { kind: "recycle-gave-up", wake: true },
    { kind: "recycle", wake: true },
    { kind: "effect", wake: true },
    { kind: "effect-backoff", wake: false },
    { kind: "effect-gave-up", wake: false },
    { kind: "start", wake: false },
    { kind: "approved-release", wake: false },
    { kind: "start-paused", wake: false },
    { kind: "input", wake: true },
    { kind: "input-quota-enabled", wake: true },
    { kind: "input-quota-disabled", wake: false },
    // A claim held by an incarnation whose process is gone is start demand;
    // a claim behind an accepted spawn is delivery the runtime still owns.
    { kind: "claimed-input", wake: true },
    { kind: "claimed-input-accepted", wake: false },
  ])("dispatches only for actionable $kind", async ({ kind, wake }) => {
    const session = await seedSchedulerRuntime(db, "safety-matrix", now);
    const start = ["start", "start-paused", "claim", "expired-claim", "handoff"].includes(kind);
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: kind === "live" || kind.startsWith("repair") ? "working" : "unknown",
      taskStatus: start
        ? "created"
        : kind === "approved-release"
          ? "planning"
          : kind === "closed-task"
            ? "completed"
            : "running",
      withRuntime: { coordinatorRuntimeId: session.runtimeId },
    });
    // Queued work counts only on a runtime eligible for the task's creator.
    await db
      .update(runtimes)
      .set({ accountId: fixture.accountId, assigneeUserId: null })
      .where(eq(runtimes.id, session.runtimeId));
    if (
      [
        "retry",
        "paused-retry",
        "goal-retry",
        "closed-window",
        "halted",
        "retry-future",
        "retry-retired",
        "retry-invalidated",
        "retry-nudge",
        "retry-quota-disabled",
        "retry-overloaded-disabled",
        "input-quota-enabled",
        "input-quota-disabled",
        "closed-task",
      ].includes(kind)
    ) {
      await db
        .update(agents)
        .set({
          retryNotBefore: kind === "retry-future" ? new Date(now.getTime() + 1) : now,
          errorType:
            kind === "retry-invalidated"
              ? "execution_repo_invalidated"
              : kind === "retry-nudge"
                ? "nudge_loop"
                : null,
          stopReason: kind === "retry-retired" ? "retired" : null,
          intentionalStopAt: kind === "retry-retired" ? now : null,
          retryReason: kind === "retry-overloaded-disabled" ? "overloaded" : null,
        })
        .where(eq(agents.id, fixture.coordinator.id));
    }
    // A quota park past its reset under disabled auto-resume waits for the
    // user; neither its retry nor its queued input is runtime work.
    if (kind.endsWith("-disabled"))
      await db
        .update(projects)
        .set({ autoResumeOnQuota: false })
        .where(eq(projects.id, fixture.projectId));
    if (
      [
        "paused-retry",
        "goal-retry",
        "closed-window",
        "halted",
        "start",
        "approved-release",
        "start-paused",
        "claim",
        "expired-claim",
        "handoff",
      ].includes(kind)
    ) {
      if (kind === "goal-retry") await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });

      await db
        .update(tasks)
        .set({ runtimeId: session.runtimeId })
        .where(eq(tasks.id, fixture.taskId));
      if (kind === "approved-release")
        await db
          .update(taskStates)
          .set({ planGate: "approved_release_pending" })
          .where(eq(taskStates.taskId, fixture.taskId));
    }
    if (kind.startsWith("repair"))
      await db
        .update(agents)
        .set({
          strandedRepairAt: now,
          intentionalStopAt: kind === "repair-grace" ? now : new Date(now.getTime() - 360_000),
          strandedRepairRetryNotBefore:
            kind === "repair-backoff" ? new Date(now.getTime() + 1) : null,
          strandedRepairRetryGaveUpAt: kind === "repair-gave-up" ? now : null,
        })
        .where(eq(agents.id, fixture.coordinator.id));
    if (kind.startsWith("recycle"))
      await db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(fixture.coordinator.id)}:recycle:0`,
          strandedRepairRetryNotBefore:
            kind === "recycle-backoff" ? new Date(now.getTime() + 1) : null,
          strandedRepairRetryGaveUpAt: kind === "recycle-gave-up" ? now : null,
        })
        .where(eq(agents.id, fixture.coordinator.id));
    if (kind.startsWith("effect")) {
      await db.insert(taskEffects).values({
        taskId: fixture.taskId,
        id: ulid(),
        originCycle: 1,
        effectKind: "runtime_wake",
        target: String(fixture.coordinator.id),
        runtimeId: session.runtimeId,
        agentId: String(fixture.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
        payload: {},
        availableAt: now,
        retryNotBefore: kind === "effect-backoff" ? new Date(now.getTime() + 1) : null,
        retryGaveUpAt: kind === "effect-gave-up" ? now : null,
      });
    }
    if (kind === "claimed-input-accepted")
      await db
        .update(agents)
        .set({ runtimeSpawnAcceptedConnectionSeq: 1 })
        .where(eq(agents.id, fixture.coordinator.id));
    if (kind.startsWith("claimed-input") || kind.startsWith("input"))
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: fixture.taskId,
        targetAgentId: fixture.coordinator.id,
        payload: "Pending work",
        kind: "assignment",
        dispatchClaimedAt: kind.startsWith("claimed-input") ? now : null,
        deliveryAttemptId: kind.startsWith("claimed-input") ? ulid() : null,
        sentSpawnIncarnationId: kind.startsWith("claimed-input") ? ulid() : null,
      });
    await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, session.runtimeId));
    expect(await checkRuntimeSafety(db, session.runtimeId, now)).toEqual(
      new Date(now.getTime() + 60_000),
    );
    expect(
      (
        await db
          .select()
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, session.runtimeId))
      ).length > 0,
    ).toBe(wake);
    expect(await hasRuntimeDueWork(db, session.runtimeId, now)).toBe(wake);
  });

  it("drains the safety backlog past four runtimes within one poll interval", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const runtimeIds = Array.from({ length: 9 }, (_, index) => `safety-backlog-${String(index)}`);
    for (const id of runtimeIds) await seedSchedulerRuntime(db, id, now);
    for (const id of runtimeIds)
      await db.update(runtimes).set({ safetyCheckAt: now }).where(eq(runtimes.id, id));
    unregister = registerSchedulerDueWorkJobs(db);
    const errors: Error[] = [];
    const runner = startDueWorkRunner(db, {
      now: () => now,
      onError: (_name, error) => {
        errors.push(error);
      },
    });
    try {
      await vi.waitFor(
        async () => {
          const rows = await db.select().from(runtimes);
          expect(
            rows.filter(
              (row) =>
                runtimeIds.includes(row.id) &&
                row.safetyCheckAt?.getTime() === now.getTime() + 60_000 &&
                row.claimToken === null,
            ),
          ).toHaveLength(9);
        },
        { timeout: 10_000 },
      );
      expect(errors).toEqual([]);
    } finally {
      await runner.stop();
      vi.useRealTimers();
    }
  });
});

describe("durable task quiescence job", () => {
  it.each(["integration-nudge", "goal-pending-decision"] as const)(
    "reads current eligibility, and retries an execution failure in the review %s branch",
    async (branch) => {
      const fixture = await scaffoldTask(db, {
        withWorker: branch === "integration-nudge",
        taskStatus: "running",
        coordinatorState: "idle",
      });
      if (branch === "integration-nudge") {
        if (!fixture.worker) throw new Error("integration candidate missing");
        await db.insert(artifacts).values({
          id: ulid(),
          taskId: fixture.taskId,
          agentId: fixture.worker.id,
          type: "commit",
          title: "unintegrated work",
          refData: { sha: "b".repeat(40) },
        });
      }
      if (branch === "goal-pending-decision")
        await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, fixture.taskId));
      const now = new Date();
      const nudge = vi
        .spyOn(
          quiescenceNudges,
          branch === "integration-nudge"
            ? "maybeFireWorkerWorkUnintegratedNudge"
            : "maybeFireGoalPendingDecisionNudge",
        )
        .mockRejectedValueOnce(new Error("quiescence nudge unavailable"));
      try {
        await armTaskQuiescence(db, fixture.taskId, { now });
        const failed = await drainTaskQuiescenceJobs(db, { now, taskId: fixture.taskId });
        expect(failed).toMatchObject({ claimed: 1, failed: 1 });
        expect(failed.errors[0]?.message).toBe("quiescence nudge unavailable");
        const [retry] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
        expect(retry?.quiescenceRetryAttempts).toBe(1);
        expect(retry?.quiescenceDueAt).toBeInstanceOf(Date);
        // The coordinator resumed before retry; a captured Idle must not run the branch.
        await db
          .update(agents)
          .set({ state: "working" })
          .where(eq(agents.id, fixture.coordinator.id));
        nudge.mockResolvedValue(false);
        await drainTaskQuiescenceJobs(db, {
          now: new Date(now.getTime() + 3000),
          taskId: fixture.taskId,
        });
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0],
        ).toMatchObject({
          quiescenceClaimToken: null,
          quiescenceRetryAttempts: 0,
          quiescenceDueAt: null,
        });
      } finally {
        nudge.mockRestore();
      }
    },
  );

  it("stops quiescence renewal immediately on abort while domain work is hung", async () => {
    const fixture = await scaffoldTask(db, { withWorker: false });
    const clock = new Date();
    await armTaskQuiescence(db, fixture.taskId, { now: clock });
    vi.useFakeTimers();
    const gate = barrier();
    const entered = barrier();
    const leaseMs = 300;
    const job = createTaskQuiescenceJob(db, {
      leaseMs,
      run: async () => {
        entered.release();
        await gate.wait;
      },
    });
    const claim = must((await job.claim(db, { limit: 1, now: clock }))[0], "quiescence claim");
    const renew = vi.spyOn(dueWorkModule, "renewDueRowLease").mockResolvedValue(true);
    const controller = new AbortController();
    const work = job.run(claim, controller.signal);
    try {
      await entered.wait;
      await vi.advanceTimersByTimeAsync(leaseMs / 3);
      expect(renew).toHaveBeenCalledTimes(2);
      controller.abort();
      const calls = renew.mock.calls.length;
      await vi.advanceTimersByTimeAsync(leaseMs * 2);
      expect(renew).toHaveBeenCalledTimes(calls);
    } finally {
      gate.release();
      await work;
      renew.mockRestore();
    }
  });

  it("defers a paused quiescence claim without consuming its durable demand or retry budget", async () => {
    const fixture = await scaffoldTask(db, { withWorker: false });
    const clock = new Date();
    await db
      .update(taskStates)
      .set({ pausedAt: clock, pausedBy: fixture.userId })
      .where(eq(taskStates.taskId, fixture.taskId));
    await armTaskQuiescence(db, fixture.taskId, { now: clock });
    const run = vi.fn(() => Promise.resolve());
    const job = createTaskQuiescenceJob(db, { run });
    const claim = must(
      (await job.claim(db, { limit: 1, now: clock }))[0],
      "paused quiescence claim",
    );
    await executeDueWorkItem(job, claim);
    expect(run).not.toHaveBeenCalled();
    expect((await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]).toMatchObject({
      quiescenceClaimToken: null,
      quiescenceRetryAttempts: 0,
      quiescenceDueAt: new Date(clock.getTime() + 30_000),
    });
    await db
      .update(taskStates)
      .set({ pausedAt: null, pausedBy: null })
      .where(eq(taskStates.taskId, fixture.taskId));
    const resumed = must(
      (await job.claim(db, { limit: 1, now: new Date(clock.getTime() + 30_000) }))[0],
      "resumed quiescence claim",
    );
    await executeDueWorkItem(job, resumed);
    expect(run).toHaveBeenCalledExactlyOnceWith(db, fixture.taskId);
    expect(
      (await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]?.quiescenceDueAt,
    ).toBeNull();
  });

  it("parks a closed task's quiescence behind its paused goal without a timer", async () => {
    const goal = await scaffoldTask(db, { withWorker: false });
    const child = await scaffoldTask(db, { withWorker: false });
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    await db
      .update(tasks)
      .set({ goalTaskId: goal.taskId, parentTaskId: goal.taskId })
      .where(eq(tasks.id, child.taskId));
    const clock = new Date();
    await db
      .update(taskStates)
      .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: clock })
      .where(eq(taskStates.taskId, child.taskId));
    const pause = (paused: boolean) =>
      db
        .update(taskStates)
        .set(
          paused ? { pausedAt: clock, pausedBy: goal.userId } : { pausedAt: null, pausedBy: null },
        )
        .where(eq(taskStates.taskId, goal.taskId));
    await armTaskQuiescence(db, child.taskId, { now: clock });
    const run = vi.fn(() => Promise.resolve());
    const job = createTaskQuiescenceJob(db, { run });
    const claimed = must((await job.claim(db, { limit: 1, now: clock }))[0], "child claim");
    // The goal pauses under the claim: the closed child parks due now, not on a timer.
    await pause(true);
    await executeDueWorkItem(job, claimed);
    expect(run).not.toHaveBeenCalled();
    expect((await db.select().from(tasks).where(eq(tasks.id, child.taskId)))[0]).toMatchObject({
      quiescenceClaimToken: null,
      quiescenceDueAt: clock,
    });
    const later = new Date(clock.getTime() + 600_000);
    expect(await job.claim(db, { limit: 5, now: later })).toEqual([]);
    expect((await drainTaskQuiescenceJobs(db, { now: later, taskId: child.taskId })).claimed).toBe(
      0,
    );
    await pause(false);
    const resumed = must((await job.claim(db, { limit: 1, now: later }))[0], "resumed claim");
    await executeDueWorkItem(job, resumed);
    expect(run).toHaveBeenCalledExactlyOnceWith(db, child.taskId);
    expect(
      (await db.select().from(tasks).where(eq(tasks.id, child.taskId)))[0]?.quiescenceDueAt,
    ).toBeNull();
  });

  it("defers completion when pause wins after the quiescence pass without resetting retry history", async () => {
    const fixture = await scaffoldTask(db, { withWorker: false });
    const clock = new Date();
    await armTaskQuiescence(db, fixture.taskId, { now: clock });
    const run = vi.fn(() => Promise.resolve());
    const job = createTaskQuiescenceJob(db, { run });
    const claim = must((await job.claim(db, { limit: 1, now: clock }))[0], "quiescence claim");
    const outcome = await job.run(claim, new AbortController().signal);
    await db
      .update(taskStates)
      .set({ pausedAt: clock, pausedBy: fixture.userId })
      .where(eq(taskStates.taskId, fixture.taskId));
    const failedAt = new Date(clock.getTime() - 60_000);
    await db
      .update(tasks)
      .set({
        quiescenceRetryAttempts: 2,
        quiescenceRetryFirstFailedAt: failedAt,
        quiescenceRetryLastError: "retained failure",
      })
      .where(eq(tasks.id, fixture.taskId));
    await job.complete(claim, outcome);
    expect((await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]).toMatchObject({
      quiescenceClaimToken: null,
      quiescenceDueAt: new Date(clock.getTime() + 30_000),
      quiescenceRetryAttempts: 2,
      quiescenceRetryFirstFailedAt: failedAt,
      quiescenceRetryLastError: "retained failure",
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(db, fixture.taskId);
    await db
      .update(taskStates)
      .set({ pausedAt: null, pausedBy: null })
      .where(eq(taskStates.taskId, fixture.taskId));
    const next = must(
      (await job.claim(db, { limit: 1, now: new Date(clock.getTime() + 30_000) }))[0],
      "deferred claim",
    );
    await executeDueWorkItem(job, next);
    expect(run).toHaveBeenCalledTimes(2);
    expect((await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]).toMatchObject({
      quiescenceDueAt: null,
      quiescenceRetryAttempts: 0,
      quiescenceRetryLastError: null,
    });
  });

  it("keeps an unpaused completion final when pause follows its completion fence", async () => {
    const fixture = await scaffoldTask(db, { withWorker: false });
    const clock = new Date();
    await armTaskQuiescence(db, fixture.taskId, { now: clock });
    const job = createTaskQuiescenceJob(db, { run: () => Promise.resolve() });
    const claim = must((await job.claim(db, { limit: 1, now: clock }))[0], "quiescence claim");
    await job.complete(claim, await job.run(claim, new AbortController().signal));
    await db
      .update(taskStates)
      .set({ pausedAt: clock, pausedBy: fixture.userId })
      .where(eq(taskStates.taskId, fixture.taskId));
    expect((await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]).toMatchObject({
      quiescenceDueAt: null,
      quiescenceClaimToken: null,
      quiescenceRetryAttempts: 0,
    });
  });

  it("does not run a reclaimed claim or let its completion clear a replacement lease", async () => {
    const fixture = await scaffoldTask(db, { withWorker: false });
    const now = new Date();
    await armTaskQuiescence(db, fixture.taskId, { now });
    const run = vi.fn(() => Promise.resolve());
    const job = createTaskQuiescenceJob(db, { run, leaseMs: 100 });
    const first = must((await job.claim(db, { limit: 1, now }))[0], "first quiescence claim");
    expect(await job.claim(db, { limit: 1, now: new Date(now.getTime() + 101) })).toEqual([]);
    const second = must(
      (await job.claim(db, { limit: 1, now: new Date(now.getTime() + 2200) }))[0],
      "replacement quiescence claim",
    );
    expect(first.row.quiescenceClaimToken).not.toBe(second.row.quiescenceClaimToken);
    await executeDueWorkItem(job, first);
    expect(run).not.toHaveBeenCalled();
    expect(
      (await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]?.quiescenceClaimToken,
    ).toBe(second.row.quiescenceClaimToken);
    await executeDueWorkItem(job, second);
    expect(run).toHaveBeenCalledExactlyOnceWith(db, fixture.taskId);
  });
});

describe("idle runtime predicates", () => {
  async function quietRuntime(name: string) {
    const session = await seedSchedulerRuntime(db, name, now);
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: "unknown",
      taskStatus: "running",
      withRuntime: { coordinatorRuntimeId: session.runtimeId },
    });
    await db
      .update(runtimes)
      .set({ accountId: fixture.accountId, assigneeUserId: null })
      .where(eq(runtimes.id, session.runtimeId));
    return { runtimeId: session.runtimeId, fixture };
  }
  const markIdle = (runtimeId: string) =>
    db.transaction((tx) => markRuntimeIdleIfQuiet(tx, runtimeId, now));
  const statusOf = async (runtimeId: string) =>
    (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0]?.status;

  it.each(["shared", "dedicated"] as const)(
    "wakes only the eligible pinned %s runtime for routed first-start marker demand",
    async (kind) => {
      const { runtimeId, fixture } = await quietRuntime("idle-routed-marker");
      const foreign = await scaffoldTask(db, { withWorker: false });
      const other = await createTestRuntime(db, {
        accountId: fixture.accountId,
      });
      await db.update(runtimes).set({ status: "idle" });
      await db
        .update(runtimes)
        .set({
          assigneeUserId: kind === "dedicated" ? fixture.userId : null,
        })
        .where(eq(runtimes.id, runtimeId));
      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: fixture.projectId,
          number: 2,
          slug: "routed-marker",
          workflowId: fixture.workflowId,
          title: "Routed",
          content: "Run",
          createdBy: fixture.userId,
          runtimeId,
          autoStartRequestedAt: now,
          deliveryCode: "not_required",
          resultRequirement: "required",
          requirePlanApproval: false,
        }),
        commandId: `routed-marker:${taskId}`,
        ingress: "integration",
        receipt: { scope: "project", scopeId: fixture.projectId },
      });
      expect(await db.select().from(agents).where(eq(agents.taskId, taskId))).toEqual([]);
      expect(await db.select().from(taskEffects)).toEqual([]);
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(true);
      expect(await hasRuntimeDueWork(db, other.runtimeId, now)).toBe(false);
      expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(false);
      await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, runtimeId));
      await checkRuntimeSafety(db, runtimeId, now);
      expect(
        await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, runtimeId)),
      ).not.toEqual([]);
      await db
        .update(runtimes)
        .set({ accountId: foreign.accountId })
        .where(eq(runtimes.id, runtimeId));
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
      if (kind === "dedicated") {
        await db
          .update(runtimes)
          .set({ accountId: fixture.accountId, assigneeUserId: foreign.userId })
          .where(eq(runtimes.id, runtimeId));
        expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
      }
      await db
        .update(runtimes)
        .set({
          accountId: fixture.accountId,
          assigneeUserId: kind === "dedicated" ? fixture.userId : null,
        })
        .where(eq(runtimes.id, runtimeId));
      await db.update(tasks).set({ autoStartRequestedAt: null }).where(eq(tasks.id, taskId));
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
      expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(true);
      // An already-started task cannot acquire wake demand from a stale marker.
      await db
        .update(tasks)
        .set({ runtimeId, autoStartRequestedAt: now })
        .where(eq(tasks.id, fixture.taskId));
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
    },
  );

  it("marks a quiet runtime idle", async () => {
    const { runtimeId } = await quietRuntime("idle-quiet");
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
    expect(await markIdle(runtimeId)).toBe(true);
    expect(await statusOf(runtimeId)).toBe("idle");
    expect(await db.transaction((tx) => markRuntimeIdleIfQuiet(tx, "missing", now))).toBe(false);
  });

  it("allows sleep for an OpenCode quota wait, with or without a reset time", async () => {
    for (const reset of [null, new Date(now.getTime() + 13 * 60 * 60 * 1000)]) {
      const { runtimeId, fixture } = await quietRuntime(
        `idle-opencode-quota-${reset?.toISOString() ?? "none"}`,
      );
      await db
        .update(agents)
        .set({
          state: "errored",
          pid: 4169,
          lastErrorKind: "quota_exceeded",
          lastErrorProviderCode: "free_tier_limit",
          lastErrorMessage: "Free usage exceeded, subscribe to Go · https://opencode.ai/go",
          retryReason: reset ? "quota_exceeded" : null,
          retryNotBefore: reset,
        })
        .where(eq(agents.id, fixture.coordinator.id));
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
      expect(await markIdle(runtimeId)).toBe(true);
      expect(await statusOf(runtimeId)).toBe("idle");
    }
  });

  it("refuses with a live agent", async () => {
    const { runtimeId, fixture } = await quietRuntime("idle-live");
    await db.update(agents).set({ state: "working" }).where(eq(agents.id, fixture.coordinator.id));
    expect(await markIdle(runtimeId)).toBe(false);
    expect(await statusOf(runtimeId)).toBe("connected");
  });

  it("refuses with due work", async () => {
    const { runtimeId, fixture } = await quietRuntime("idle-due");
    await db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: fixture.taskId,
      targetAgentId: fixture.coordinator.id,
      payload: "Pending work",
      kind: "assignment",
    });
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(true);
    expect(await markIdle(runtimeId)).toBe(false);
  });

  it("refuses with a running git push", async () => {
    const { runtimeId, fixture } = await quietRuntime("idle-push");
    await db.insert(gitPushRequests).values({
      id: ulid(),
      taskId: fixture.taskId,
      projectId: fixture.projectId,
      coordinatorAgentId: fixture.coordinator.id,
      runtimeId,
      repoUrl: "https://example.test/repo.git",
      gitProvider: "github",
      defaultBranch: "main",
      branch: "task/test",
      origin: "manual",
      timeoutSeconds: 30,
      state: "running",
      deadlineAt: new Date(now.getTime() + 60_000),
    });
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
    expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(false);
    expect(await markIdle(runtimeId)).toBe(false);
    await db.update(gitPushRequests).set({ state: "succeeded", completedAt: now });
    expect(await markIdle(runtimeId)).toBe(true);
  });
});

describe("repository reach claim gates", () => {
  type Served = Awaited<ReturnType<typeof scaffoldTask>>;
  const sources: {
    name: string;
    job: () => { claim: (db: TestDb, options: { limit: number; now?: Date }) => Promise<object[]> };
    seed: (f: Served) => Promise<void>;
    stale: { table: string; due: string; claim: string };
  }[] = [
    {
      name: "pr-reconcile",
      stale: { table: "pr_reconciles", due: "due_at", claim: "" },
      job: () => createPrReconcileJob(db),
      seed: async (f) => {
        await db.insert(prReconciles).values({
          id: ulid(),
          projectId: f.projectId,
          taskId: f.taskId,
          repoId: "7",
          prNumber: 1,
          dueAt: now,
        });
      },
    },
    {
      name: "pr-mergeability-recheck",
      stale: { table: "artifacts", due: "mergeability_next_check_at", claim: "mergeability_" },
      job: () => createMergeabilityRecheckJob(db),
      seed: async (f) => {
        await db.insert(artifacts).values({
          id: ulid(),
          projectId: f.projectId,
          taskId: f.taskId,
          type: "pr",
          title: "PR",
          refData: {},
          mergeabilityNextCheckAt: now,
        });
      },
    },
    {
      name: "project-webhook-reconcile",
      stale: { table: "project_webhook_reconciles", due: "due_at", claim: "" },
      job: () => createProjectWebhookReconcileJob(db),
      seed: async (f) => {
        await db.insert(projectWebhookReconciles).values({ projectId: f.projectId, dueAt: now });
      },
    },
    {
      name: "forge-ci-head-settle",
      stale: { table: "forge_ci_head_states", due: "due_at", claim: "" },
      job: () => createForgeCiHeadJob(db),
      seed: async (f) => {
        await db.insert(forgeCiHeadStates).values({
          accountId: f.accountId,
          provider: "github",
          host: "github.com",
          forgeRepoId: "7",
          headSha: "a".repeat(40),
          authority: {
            provider: "github",
            accountId: f.accountId,
            config: { via: "pat", projectId: f.projectId },
            repository: {
              host: "github.com",
              id: "7",
              fullPath: "o/r",
              url: "https://github.com/o/r",
            },
            lifecycleRevision: null,
            accessRevision: null,
            secretId:
              (await db.select().from(secrets).where(eq(secrets.scopeId, f.projectId)))[0]?.id ??
              null,
            secretUpdatedAt: null,
          },
          projectIds: [f.projectId],
          dueAt: now,
          // A recent eligibility check is what holds a head for a runtime.
          eligibleCheckedAt: now,
        });
      },
    },
    {
      name: "project-hook-cleanup",
      stale: { table: "project_hook_cleanups", due: "due_at", claim: "" },
      job: () => createProjectHookCleanupJob(db),
      seed: async (f) => {
        await db.insert(projectHookCleanups).values({
          id: ulid(),
          accountId: f.accountId,
          projectId: f.projectId,
          provider: "github",
          repoUrl: "https://github.com/o/r",
          hookId: "41",
          dueAt: now,
        });
      },
    },
  ];
  const retrySources: Pick<(typeof sources)[number], "name" | "stale" | "seed">[] = [
    ...sources,
    {
      name: "provider-merge-binding-repair",
      stale: { table: "provider_event_receipts", due: "repair_due_at", claim: "repair_" },
      seed: async (f) => {
        const id = ulid();
        await db.insert(providerEventReceipts).values({
          id,
          projectId: f.projectId,
          taskId: f.taskId,
          provider: "github",
          deliveryId: id,
          payloadHash: "a".repeat(64),
          eventKind: "pull_request_merged",
          subjectKind: "pull_request",
          providerSubjectId: "41",
          providerSubjectNumber: 41,
          eventPayload: {
            providerPullRequestId: "41",
            number: 41,
            headBranch: "feature",
            terminalHeadSha: "a".repeat(40),
            mergeCommitSha: "b".repeat(40),
            occurredAt: now.toISOString(),
          },
          repairDueAt: now,
        });
      },
    },
    {
      name: "forge-tag-confirmation",
      stale: { table: "forge_tag_confirmations", due: "due_at", claim: "" },
      seed: async (f) => {
        const actor = { providerUserId: "41", isBot: false, machine: false };
        const [inbox] = await db
          .insert(integrationInbox)
          .values({
            accountId: f.accountId,
            provider: "github",
            connectionKey: f.projectId,
            occurrenceId: ulid(),
            payloadHash: "a".repeat(64),
            eventClass: "provider_state_fact",
            eventType: "tag",
            actor,
            envelope: {
              provider: "github",
              type: "tag",
              actor,
              subject: { tag: "v1" },
              receivedAt: now.toISOString(),
            },
            payload: { kind: "tag", tag: "v1", headSha: "a".repeat(40) },
            accessTarget: { kind: "forge", frozen: {} },
            receivedAt: now,
          })
          .returning();
        if (!inbox) throw new Error("missing tag inbox");
        await db.insert(forgeTagConfirmations).values({
          id: ulid(),
          inboxId: inbox.id,
          accountId: f.accountId,
          provider: "github",
          authority: {
            provider: "github",
            accountId: f.accountId,
            config: { via: "pat", projectId: f.projectId },
            repository: {
              host: "github.com",
              id: "7",
              fullPath: "o/r",
              url: "https://github.com/o/r",
            },
            lifecycleRevision: null,
            accessRevision: null,
            secretId:
              (await db.select().from(secrets).where(eq(secrets.scopeId, f.projectId)))[0]?.id ??
              null,
            secretUpdatedAt: null,
          },
          tag: "v1",
          objectSha: "a".repeat(40),
          dueAt: now,
        });
      },
    },
  ];
  const connect = (runtimeId: string) =>
    db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: `connection-${runtimeId}`,
        activeConnectionSeq: 1,
        connectionLeaseAt: now,
      })
      .where(eq(runtimes.id, runtimeId));
  const demand = async (runtimeId: string, mode: "exact" | "candidate" = "exact") =>
    (
      await db.execute<{ due: boolean }>(
        sql`SELECT ${runtimeRepositoryDemandSql(runtimeId, now, mode)} AS due`,
      )
    ).rows[0]?.due;
  async function servedTask() {
    const f = await scaffoldTask(db, { withWorker: false });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
    return { f, runtimeId };
  }

  const idScope = "repo:github:github.com:7";
  const urlScope = "repo-url:github.com/o/r";
  it.each([
    ["pr_reconciles", "known ID", idScope, urlScope],
    ["pr_reconciles", "URL only", urlScope, idScope],
    ["project_hook_cleanups", "same repository", idScope, urlScope],
    ["project_hook_cleanups", "replacement repository", urlScope, idScope],
    ["project_hook_cleanups", "orphan", urlScope, idScope],
  ] as const)(
    "%s matches the exact %s scope for demand and admission",
    async (table, mode, exact, unrelated) => {
      const { f, runtimeId } = await servedTask();
      const source = must(
        retrySources.find((s) => s.stale.table === table),
        "source",
      );
      await source.seed(f);
      await db
        .update(projects)
        .set({
          forgeRepoId: mode === "URL only" ? null : "7",
          repoUrl:
            mode === "replacement repository"
              ? "https://github.com/o/new"
              : "https://github.com/o/r",
        })
        .where(eq(projects.id, f.projectId));
      if (mode === "orphan") await db.update(projectHookCleanups).set({ projectId: null });
      const owner = must(
        (await db.execute<{ id: string }>(sql`SELECT id FROM ${sql.raw(table)}`)).rows[0],
        "owner",
      );
      const pat = must(
        (await db.select().from(secrets).where(eq(secrets.scopeId, f.projectId)))[0],
        "PAT",
      );
      const cause = ulid();
      await db.insert(externalFailureCauses).values({
        id: cause,
        accountId: f.accountId,
        system: "github",
        scopeKey: unrelated,
        workKind:
          table === "pr_reconciles"
            ? "forge_pr_read:getPullRequest"
            : "forge_hook_cleanup:deleteWebhook",
        credentialKey: mode === "orphan" ? "none" : `pat:${pat.id}`,
        blockedAt: now,
      });
      const check = async (blocked: boolean) => {
        expect(await demand(runtimeId)).toBe(!blocked);
        expect(await forgeDueAdmission(db, table, owner.id, now)).toMatchObject({
          blocked,
          key: { scopeKey: exact },
        });
      };
      await check(false);
      await db
        .update(externalFailureCauses)
        .set({ scopeKey: exact })
        .where(eq(externalFailureCauses.id, cause));
      await check(true);
    },
  );

  it.each([
    ["pr_reconciles", "normal", "app"],
    ["artifacts", "normal", "app"],
    ["provider_event_receipts", "normal", "app"],
    ["project_webhook_reconciles", "github", "pat"],
    ["project_webhook_reconciles", "gitlab", "gitlab_bot"],
    ["project_hook_cleanups", "ordinary", "pat"],
    ["project_hook_cleanups", "forced without secret", "none"],
    ["project_hook_cleanups", "deletion", "pat"],
    ["project_hook_cleanups", "deletion without secret", "app"],
    ["project_hook_cleanups", "orphan", "none"],
    ["project_hook_reconciles", "restore", "pat"],
  ] as const)("%s selects the %s credential for runtime demand", async (table, mode, choice) => {
    const { f, runtimeId } = await servedTask();
    const pat = must(
      (await db.select().from(secrets).where(eq(secrets.scopeId, f.projectId)))[0],
      "project PAT",
    );
    let integrationId: string;
    if (mode === "gitlab") {
      await db
        .update(projects)
        .set({ gitProvider: "gitlab", repoUrl: "https://gitlab.com/o/r" })
        .where(eq(projects.id, f.projectId));
      integrationId = await seedGitlabBot(db, {
        accountId: f.accountId,
        host: "gitlab.com",
        memberships: [{ kind: "project", path: "o/r", projectId: "7", accessLevel: 40 }],
      });
    } else {
      integrationId = ulid();
      await db.insert(accountIntegrations).values({
        id: integrationId,
        accountId: f.accountId,
        provider: "github_app",
        externalId: "42",
        displayName: "App",
        config: {
          targetLogin: "o",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: f.userId,
          coverageSyncedAt: now.toISOString(),
        },
        coverage: [{ repoId: "7", key: "o/r", fullName: "o/r" }],
      });
    }
    if (mode.includes("without secret")) await db.delete(secrets).where(eq(secrets.id, pat.id));
    if (table === "project_hook_reconciles") {
      await db
        .update(projects)
        .set({ webhookCutoverIntegrationId: integrationId })
        .where(eq(projects.id, f.projectId));
      await db
        .insert(projectHookReconciles)
        .values({ projectId: f.projectId, dueAt: now })
        .onConflictDoUpdate({ target: projectHookReconciles.projectId, set: { dueAt: now } });
      expect(await demand(runtimeId)).toBe(false); // The App still covers this project.
      await db
        .update(accountIntegrations)
        .set({ coverage: [] })
        .where(eq(accountIntegrations.id, integrationId));
    } else {
      await must(
        retrySources.find((s) => s.stale.table === table),
        "source",
      ).seed(f);
    }
    if (mode.startsWith("deletion")) {
      await db.insert(hardDeletionRequests).values({
        id: f.projectId,
        kind: "project",
        projectId: f.projectId,
        accountId: f.accountId,
      });
      await db.update(projectHookCleanups).set({ deletionRequestId: f.projectId });
    }
    if (mode === "orphan") await db.update(projectHookCleanups).set({ projectId: null });
    const idColumn =
      table === "project_webhook_reconciles" || table === "project_hook_reconciles"
        ? "project_id"
        : "id";
    const owner = must(
      (
        await db.execute<{ id: string }>(
          sql`SELECT ${sql.raw(idColumn)} AS id FROM ${sql.raw(table)}`,
        )
      ).rows[0],
      "owner",
    );
    const key = must(await forgeDueAdmission(db, table, owner.id, now), "admission").key;
    const expectedKey =
      choice === "none"
        ? "none"
        : choice === "pat"
          ? `pat:${pat.id}`
          : `${choice}:${integrationId}`;
    expect(key.credentialKey).toBe(expectedKey);
    const cause = ulid();
    await db.insert(externalFailureCauses).values({
      ...key,
      id: cause,
      blockedAt: now,
      credentialKey: choice === "pat" ? `app:${integrationId}` : `pat:${pat.id}`,
    });
    const expectDecision = async (due: boolean) => {
      // A blocked credential still has a ready source row: only the exact check rejects it.
      expect(await demand(runtimeId, "candidate")).toBe(true);
      expect(await demand(runtimeId)).toBe(due);
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(due);
      expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(!due);
    };
    await expectDecision(true);
    await db
      .update(externalFailureCauses)
      .set({ credentialKey: expectedKey })
      .where(eq(externalFailureCauses.id, cause));
    await expectDecision(false);
  });

  it.each([
    { gate: "ready deletion registration", wake: true },
    { gate: "expired deletion lease with future retry", retry: true, wake: false },
    { gate: "blocked deletion request", blocked: true, wake: false },
    { gate: "ordinary cleanup during project deletion", ordinary: true, wake: false },
  ])("cleanup occupancy: $gate", async ({ ordinary, retry, blocked, wake }) => {
    const { f, runtimeId } = await servedTask();
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: now })
      .where(eq(projects.id, f.projectId));
    await db.insert(hardDeletionRequests).values({
      id: f.projectId,
      kind: "project",
      accountId: f.accountId,
      projectId: f.projectId,
      blockedReason: blocked ? "failed" : null,
    });
    await db.insert(projectHookCleanups).values({
      id: ulid(),
      projectId: f.projectId,
      accountId: f.accountId,
      provider: "github",
      repoUrl: "https://github.com/o/r",
      hookId: "cleanup",
      deletionRequestId: ordinary ? null : f.projectId,
      registrationId: ordinary ? null : "pending-registration",
      dueAt: ordinary ? now : null,
      claimToken: retry ? "expired" : null,
      claimUntil: retry ? new Date(now.getTime() - 1) : null,
      retryNotBefore: retry ? new Date(now.getTime() + 1) : null,
    });
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(wake);
    expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(!wake);
  });

  it.each(
    retrySources.flatMap((source) => [false, true].map((tombstone) => ({ ...source, tombstone }))),
  )(
    "$name admits only its reached operation with one healthy read and reuses nested wrappers (reset=$tombstone)",
    async ({ seed, stale, tombstone }) => {
      const { f } = await servedTask();
      await seed(f);
      const idColumn = stale.table === "project_webhook_reconciles" ? "project_id" : "id";
      const id = must(
        (
          await db.execute<{ id: string }>(
            sql`SELECT ${sql.raw(idColumn)}::text AS id FROM ${sql.raw(stale.table)} LIMIT 1`,
          )
        ).rows[0],
        "due row",
      ).id;
      if (tombstone) {
        const admission = must(await forgeDueAdmission(db, stale.table, id, now), "budget key");
        await db.insert(externalFailureCauses).values({
          id: ulid(),
          ...admission.key,
          episode: 2,
          failureRevision: 3,
          resetAt: new Date(now.getTime() - 60_000),
        });
      }
      await db.execute(sql`UPDATE ${sql.raw(stale.table)} SET ${sql.raw(stale.claim + "claim_token")} = 'budget:lease',
        ${sql.raw(stale.claim + "claim_until")} = ${new Date(now.getTime() + 60_000)} WHERE ${sql.raw(idColumn)} = ${id}`);
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      const provider = vi.fn(() => Promise.resolve(true));
      try {
        await runForgeDueUnit(
          db,
          stale.table,
          id,
          () =>
            runForgeDueUnit(db, stale.table, id, async () => {
              await forgeDueCall(() => forgeDueCall(provider));
              return { next: null };
            }),
          now,
          {
            leaseToken: "budget:lease",
            credentialFingerprint: "credential:1",
          },
        );
        expect(provider).toHaveBeenCalledOnce();
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          commits: 0,
          savepoints: 0,
          releases: 0,
        });
      } finally {
        restore();
      }
    },
  );

  it.each(
    ["installation", "redelivery"].flatMap((family) =>
      [false, true].map((tombstone) => ({ family, tombstone })),
    ),
  )(
    "$family admits each reached installation operation once (reset=$tombstone)",
    async ({ family, tombstone }) => {
      const { f } = await servedTask();
      const integrationId = ulid();
      const installationId = "42";
      await db.insert(accountIntegrations).values({
        id: integrationId,
        accountId: f.accountId,
        provider: "github_app",
        externalId: installationId,
        displayName: "App",
        config: {
          targetLogin: "Acme",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: f.userId,
          coverageSyncedAt: now.toISOString(),
        },
        coverage: [],
      });
      const table =
        family === "installation" ? "github_app_installation_reconciles" : "webhook_deliveries";
      let id = installationId;
      if (family === "installation") {
        await db.insert(githubAppInstallationReconciles).values({ installationId, dueAt: now });
      } else {
        const claim = await claimWebhookDelivery(db, {
          scope: "installation",
          installationId,
          projectId: null,
          deliveryId: ulid(),
          bodySha256: "a".repeat(64),
          event: "push",
          action: null,
        });
        if (claim.kind !== "claimed") throw new Error("Missing installation receipt");
        expect(claim.binding).toMatchObject({ accountId: f.accountId, integrationId });
        id = claim.receiptId;
        await db
          .update(webhookDeliveries)
          .set({ status: "failed", claimToken: null, leaseUntil: null, nextAttemptAt: now })
          .where(eq(webhookDeliveries.id, id));
      }
      if (tombstone) {
        const admission = must(await forgeDueAdmission(db, table, id, now), "installation key");
        await db.insert(externalFailureCauses).values({
          id: ulid(),
          ...admission.key,
          episode: 2,
          failureRevision: 3,
          resetAt: new Date(now.getTime() - 60_000),
        });
      }
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        await runForgeDueUnit(
          db,
          table,
          id,
          async () => {
            expect(await forgeDueCall(() => Promise.resolve(true))).toBe(true);
            expect(counter.counts()).toMatchObject({
              statements: 1,
              reads: 1,
              writes: 0,
              locks: 0,
              transactions: 0,
            });
            const operation = family === "installation" ? "listRepositories" : "redeliver";
            expect(
              await forgeDueCall(
                () => forgeDueCall(() => Promise.resolve(true), undefined, undefined, operation),
                undefined,
                undefined,
                operation,
              ),
            ).toBe(true);
            return { next: null };
          },
          now,
        );
        expect(counter.counts()).toMatchObject({
          statements: 2,
          reads: 2,
          writes: 0,
          locks: 0,
          transactions: 0,
          savepoints: 0,
          releases: 0,
        });
      } finally {
        restore();
      }
    },
  );

  it("does no admission work for a DB-only run and re-admits a changed credential fingerprint", async () => {
    const { f } = await servedTask();
    const id = ulid();
    await db.insert(prReconciles).values({
      id,
      projectId: f.projectId,
      taskId: f.taskId,
      repoId: "7",
      prNumber: 1,
      dueAt: now,
    });
    const pat = must(
      (await db.select().from(secrets).where(eq(secrets.scopeId, f.projectId)))[0],
      "PAT",
    );
    const fallbackProject = {
      ...must((await db.select().from(projects).where(eq(projects.id, f.projectId)))[0], "project"),
      id: ulid(),
      slug: `fallback-${ulid()}`,
    };
    await db.insert(projects).values(fallbackProject);
    const fallback = { ...pat, id: ulid(), scopeId: fallbackProject.id };
    await db.insert(secrets).values(fallback);
    const fingerprint = (id: string, updatedAt: Date) =>
      JSON.stringify(["pat", null, null, null, id, updatedAt.toISOString()]);
    const counter = createSqlStatementCounter();
    let restore = instrumentPgliteStatements(pglite, counter);
    try {
      expect(
        await runForgeDueUnit(db, "pr_reconciles", id, () => Promise.resolve({ next: null })),
      ).toEqual({ next: null });
      expect(counter.counts().statements).toBe(0);
      await runForgeDueUnit(db, "pr_reconciles", id, async () => {
        const call = () => Promise.resolve(true);
        await forgeDueCall(call, undefined, undefined, undefined, undefined, {
          key: `pat:${pat.id}`,
          fingerprint: fingerprint(pat.id, pat.updatedAt),
        });
        await forgeDueCall(call, undefined, undefined, undefined, undefined, {
          key: `pat:${pat.id}`,
          fingerprint: fingerprint(pat.id, pat.updatedAt),
        });
        // The rotation is fixture setup, excluded from the operation wire budget.
        restore();
        const revision = new Date(pat.updatedAt.getTime() + 1);
        await db.update(secrets).set({ updatedAt: revision }).where(eq(secrets.id, pat.id));
        restore = instrumentPgliteStatements(pglite, counter);
        await forgeDueCall(call, undefined, undefined, undefined, undefined, {
          key: `pat:${pat.id}`,
          fingerprint: fingerprint(pat.id, revision),
        });
        await forgeDueCall(call, undefined, undefined, undefined, undefined, {
          key: `pat:${fallback.id}`,
          fingerprint: fingerprint(fallback.id, fallback.updatedAt),
        });
        return { next: null };
      });
      expect(counter.counts()).toMatchObject({
        statements: 3,
        reads: 3,
        writes: 0,
        locks: 0,
        transactions: 0,
        savepoints: 0,
        releases: 0,
      });
    } finally {
      restore();
    }
  });

  it("folds mergeability and binding-repair producer observations into their baseline writes", async () => {
    const { f } = await servedTask();
    const artifactId = ulid();
    await db.insert(artifacts).values({
      id: artifactId,
      projectId: f.projectId,
      taskId: f.taskId,
      type: "pr",
      title: "PR",
      refData: {},
    });
    const source = must(
      retrySources.find((source) => source.name === "provider-merge-binding-repair"),
      "binding source",
    );
    await source.seed(f);
    const receipt = must(
      (await db.select({ id: providerEventReceipts.id }).from(providerEventReceipts))[0],
      "receipt",
    );
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      await armMergeabilityRecheck(db, artifactId, now, "a".repeat(40));
      expect(counter.counts()).toMatchObject({
        statements: 4,
        reads: 1,
        writes: 1,
        locks: 1,
        transactions: 1,
        commits: 1,
        savepoints: 0,
        releases: 0,
      });
      counter.reset();
      await armProviderMergeRepair(db, { receiptId: receipt.id }, { now });
      expect(counter.counts()).toMatchObject({
        statements: 4,
        reads: 1,
        writes: 1,
        locks: 1,
        transactions: 1,
        commits: 1,
        savepoints: 0,
        releases: 0,
      });
    } finally {
      restore();
    }
  });

  it.each(retrySources)(
    "$name parks access failures before a sleeping runtime and fences re-arms",
    async ({ seed, stale }) => {
      const { f, runtimeId } = await servedTask();
      await seed(f);
      const idColumn = stale.table === "project_webhook_reconciles" ? "project_id" : "id";
      const [owner] = (
        await db.execute<{ id: string }>(
          sql`SELECT ${sql.raw(idColumn)}::text AS id FROM ${sql.raw(stale.table)} LIMIT 1`,
        )
      ).rows;
      const id = owner?.id;
      if (!id) throw new Error("missing retry owner");
      const admission = await forgeDueAdmission(db, stale.table, id, now);
      if (!admission) throw new Error("missing cause admission");
      const provider = vi.fn(() =>
        Promise.reject(new GitProviderError("secret", 403, "forbidden")),
      );
      const outcome = await runForgeDueUnit(
        db,
        stale.table,
        id,
        async () => {
          await forgeDueCall(provider);
          return { next: null };
        },
        now,
      );
      if (!("retryable" in outcome) || !outcome.external) throw new Error("missing typed failure");
      const persistedCause = must(
        await recordExternalFailure(db, outcome.external, { now }),
        "recorded cause",
      );
      expect(provider).toHaveBeenCalledOnce();
      expect(await demand(runtimeId)).toBe(false);
      const [cause] = await db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.id, persistedCause.id));
      expect(cause?.blockedAt).toEqual(now);
      await db.execute(
        sql`UPDATE ${sql.raw(stale.table)} SET ${sql.raw(stale.due)} = ${now}, ${sql.raw(stale.claim + "retry_first_failed_at")} = NULL, ${sql.raw(stale.claim + "retry_gave_up_at")} = NULL WHERE ${sql.raw(idColumn)} = ${id}`,
      );
      await db.transaction((tx) => gateForgeDueDemand(tx, stale.table, id));
      const attempted = vi.fn(() => Promise.resolve({ next: null }));
      expect(
        await runForgeDueUnit(db, stale.table, id, () => forgeDueCall(attempted), now),
      ).toHaveProperty("retryable", "external_cause_blocked");
      expect(attempted).not.toHaveBeenCalled();
      expect(await demand(runtimeId)).toBe(false);
    },
  );
  it.each(retrySources)(
    "$name inherits the cause deadline into re-armed rows",
    async ({ seed, stale }) => {
      const { f, runtimeId } = await servedTask();
      await seed(f);
      const idColumn = stale.table === "project_webhook_reconciles" ? "project_id" : "id";
      const [row] = (
        await db.execute<{ id: string }>(
          sql`SELECT ${sql.raw(idColumn)}::text AS id FROM ${sql.raw(stale.table)} LIMIT 1`,
        )
      ).rows;
      if (!row) throw new Error("missing retry owner");
      const first = new Date(now.getTime() - 23 * 3600000);
      const admission = await forgeDueAdmission(db, stale.table, row.id, first);
      if (!admission) throw new Error("missing cause admission");
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GitProviderError("", 503, "transient")),
        { now: first },
      );
      await db.transaction((tx) => gateForgeDueDemand(tx, stale.table, row.id));
      const [state] = (
        await db.execute<{ first: string }>(
          sql`SELECT ${sql.raw(stale.claim + "retry_first_failed_at")}::text AS first FROM ${sql.raw(stale.table)} WHERE ${sql.raw(idColumn)} = ${row.id}`,
        )
      ).rows;
      expect(state && new Date(state.first)).toEqual(first);
      const expired = new Date(first.getTime() + 86400000);
      expect((await forgeDueAdmission(db, stale.table, row.id, expired))?.blocked).toBe(true);
      expect(await demand(runtimeId)).toBe(false);
    },
  );
  it.each(["pr_reconciles"] as const)(
    "%s re-admits a credential-only change without crossing a scope or a blocked credential",
    async (table) => {
      for (const mode of ["fresh", "blocked", "scope-changed"] as const) {
        const { f, runtimeId } = await servedTask();
        const source = retrySources.find((source) => source.stale.table === table);
        if (!source) throw new Error("missing source");
        const secret = must(
          (await db.select().from(secrets).where(eq(secrets.scopeId, f.projectId)))[0],
          "PAT",
        );
        await db.delete(secrets).where(eq(secrets.id, secret.id));
        await source.seed(f);
        const [row] = (
          await db.execute<{ id: string }>(
            sql`SELECT id FROM ${sql.raw(table)} WHERE project_id = ${f.projectId}`,
          )
        ).rows;
        if (!row) throw new Error("missing owner");
        const admission = await forgeDueAdmission(db, table, row.id, now);
        if (admission?.key.credentialKey !== "none") throw new Error("missing no-credential gate");
        const persistedCause = must(
          await recordExternalFailure(
            db,
            externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
            { now },
          ),
          "recorded cause",
        );
        let nextCauseId: string | undefined;
        if (mode === "blocked") {
          const next = await externalCauseGate(
            db,
            { ...admission.key, credentialKey: `pat:${secret.id}` },
            { now },
          );
          const nextCause = must(
            await recordExternalFailure(
              db,
              externalFailureReport(next, new GitProviderError("", 403, "forbidden")),
              { now },
            ),
            "recorded next cause",
          );
          nextCauseId = nextCause.id;
        }
        await db.insert(secrets).values(secret);
        if (mode === "scope-changed")
          await db
            .update(projects)
            .set({ repoUrl: "https://github.com/o/other" })
            .where(eq(projects.id, f.projectId));
        await clearExternalFailureCauses(
          db,
          { accountId: f.accountId, causeId: persistedCause.id },
          "repository_saved",
        );
        const [after] = (
          await db.execute<{ due: string | null; gave_up: string | null; first: string | null }>(
            sql`SELECT due_at::text AS due, retry_gave_up_at::text AS gave_up, retry_first_failed_at::text AS first FROM ${sql.raw(table)} WHERE id = ${row.id}`,
          )
        ).rows;
        expect(Boolean(after?.due)).toBe(mode === "fresh");
        expect(Boolean(after?.gave_up)).toBe(mode !== "fresh");
        if (mode === "fresh") expect(after?.first).toBeNull();
        else expect(await demand(runtimeId)).toBe(false);
        if (nextCauseId)
          expect(
            await db
              .select()
              .from(externalFailureBlockedWork)
              .where(eq(externalFailureBlockedWork.causeId, nextCauseId)),
          ).toMatchObject([{ workKind: table, workId: row.id }]);
      }
    },
  );
  it("resets a linked retry clock when an in-flight failure settles after Retry", async () => {
    const { f } = await servedTask();
    await must(sources[0], "PR source").seed(f);
    const row = must(
      (await db.select().from(prReconciles).where(eq(prReconciles.projectId, f.projectId)))[0],
      "PR",
    );
    const admission = await forgeDueAdmission(db, "pr_reconciles", row.id);
    if (!admission) throw new Error("missing admission");
    const persistedCause = must(
      await recordExternalFailure(
        db,
        externalFailureReport(admission, { errorClass: "forbidden" }),
      ),
      "recorded PR cause",
    );
    const first = new Date(Date.now() - 3600000);
    await db
      .update(prReconciles)
      .set({
        claimToken: "active",
        claimUntil: new Date(Date.now() + 60000),
        retryFirstFailedAt: first,
      })
      .where(eq(prReconciles.id, row.id));
    await clearExternalFailureCauses(
      db,
      { accountId: f.accountId, causeId: persistedCause.id },
      "manual_retry",
    );
    expect(
      (await db.select().from(externalFailureBlockedWork))[0]?.unblockPendingAt,
    ).toBeInstanceOf(Date);
    await db
      .update(prReconciles)
      .set({
        claimToken: null,
        claimUntil: null,
        dueAt: new Date(),
        retryFirstFailedAt: first,
        retryLastError: "external_failure",
      })
      .where(eq(prReconciles.id, row.id));
    const sweep = createExternalFailureUnblockSweepJob(db);
    for (const item of await sweep.claim(db, { limit: 10, now: new Date(Date.now() + 10000) })) {
      const outcome = await sweep.run(item);
      await sweep.complete(item, outcome);
    }
    expect(
      (await db.select().from(prReconciles).where(eq(prReconciles.id, row.id)))[0],
    ).toMatchObject({ retryFirstFailedAt: null, retryGaveUpAt: null, retryAttempts: 0 });
    expect(await db.select().from(externalFailureBlockedWork)).toEqual([]);
  });
  it("transfers CI demand without holding or waking a runtime", async () => {
    const { f, runtimeId } = await servedTask();
    await db.insert(artifacts).values({
      id: ulid(),
      projectId: f.projectId,
      taskId: f.taskId,
      type: "pr",
      title: "PR",
      refData: {},
      ciNextCheckAt: now,
    });
    expect(await demand(runtimeId)).toBe(false);
    expect(await createCiDemandTransferJob(db).claim(db, { limit: 1, now })).toHaveLength(1);
  });
  it("consumes typed failures and releases exhausted/blocked rows from runtime demand", async () => {
    const { f, runtimeId } = await servedTask();
    const id = ulid();
    await db.insert(prReconciles).values({
      id,
      projectId: f.projectId,
      taskId: f.taskId,
      repoId: "7",
      prNumber: 1,
      dueAt: now,
    });
    const admission = await externalCauseGate(
      db,
      {
        accountId: f.accountId,
        system: "github",
        scopeKey: "repo:github:github.com:7",
        workKind: "forge_pr_read:getPullRequest",
        credentialKey: "pat:fixture",
      },
      { now },
    );
    await connect(runtimeId);
    const [claimed] = await claimDueRows(db, { ...prReconcileColumns, now, limit: 1 });
    if (!claimed?.claimToken) throw new Error("expected claim");
    await completeDueRow(db, {
      ...prReconcileColumns,
      id,
      token: claimed.claimToken,
      now,
      outcome: {
        retryable: "redacted",
        external: externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
      },
    });
    expect((await db.select().from(prReconciles).where(eq(prReconciles.id, id)))[0]).toMatchObject({
      dueAt: null,
      retryLastError: "external_cause_blocked",
      retryGaveUpAt: now,
    });
    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
    expect(await demand(runtimeId)).toBe(false);
  });
  it("clears every exact successful operation only after the original claim fence", async () => {
    const { f, runtimeId } = await servedTask();
    const rowId = ulid();
    await db.insert(prReconciles).values({
      id: rowId,
      projectId: f.projectId,
      taskId: f.taskId,
      repoId: "7",
      prNumber: 1,
      dueAt: now,
    });
    const base = {
      accountId: f.accountId,
      system: "github" as const,
      scopeKey: "repo:github:github.com:7",
      workKind: "forge_pr_read:getPullRequest",
    };
    const successes = [];
    for (const credentialKey of ["pat:first", "pat:second"]) {
      const key = { ...base, credentialKey };
      const admission = await externalCauseGate(db, key, { now });
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GitProviderError("", 503, "transient")),
        { now },
      );
      successes.push(await externalCauseGate(db, key, { now }));
    }
    await connect(runtimeId);
    const claim = must(
      (await claimDueRows(db, { ...prReconcileColumns, limit: 1, now }))[0],
      "claim",
    );
    const outcome = { next: null, externalSuccesses: successes };
    await completeDueRow(db, { ...prReconcileColumns, id: rowId, token: "stale", now, outcome });
    expect(
      (await db.select().from(externalFailureCauses)).filter((cause) => cause.firstFailedAt),
    ).toHaveLength(2);
    if (!claim.claimToken) throw new Error("missing claim");
    await completeDueRow(db, {
      ...prReconcileColumns,
      id: rowId,
      token: claim.claimToken,
      now,
      outcome,
    });
    expect(
      (await db.select().from(externalFailureCauses)).filter((cause) => cause.firstFailedAt),
    ).toEqual([]);
  });
  it("excludes an exhausted expired claim from wake demand and lets the DB claim settle it", async () => {
    const { f, runtimeId } = await servedTask();
    await db.insert(prReconciles).values({
      id: ulid(),
      projectId: f.projectId,
      taskId: f.taskId,
      repoId: "7",
      prNumber: 1,
      dueAt: null,
      claimToken: "stale",
      claimUntil: new Date(now.getTime() - 1),
      retryFirstFailedAt: new Date(now.getTime() - 86400000),
    });
    expect(await demand(runtimeId)).toBe(false);
    expect(await createPrReconcileJob(db).claim(db, { limit: 1, now })).toEqual([]);
    expect((await db.select().from(prReconciles))[0]?.claimToken).toBeNull();
  });
  it.each(sources)(
    "$name holds due work for a sleeping serving runtime and claims it after the handshake",
    async ({ job, seed }) => {
      const { f, runtimeId } = await servedTask();
      await seed(f);
      expect(await job().claim(db, { limit: 10, now })).toEqual([]);
      expect(await demand(runtimeId)).toBe(true);
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(true);
      const outsider = await seedSchedulerRuntime(db, "repository-outsider", now);
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, outsider.runtimeId));
      expect(await demand(outsider.runtimeId)).toBe(false);
      await connect(runtimeId);
      expect(await job().claim(db, { limit: 10, now })).toHaveLength(1);
    },
  );

  it.each(sources)(
    "$name holds an expired claim for a sleeping serving runtime and recovers it after the handshake",
    async ({ job, seed, stale }) => {
      const { f, runtimeId } = await servedTask();
      await seed(f);
      await db.execute(
        sql`UPDATE ${sql.raw(stale.table)} SET ${sql.raw(stale.due)} = NULL,
          ${sql.raw(`${stale.claim}claim_token`)} = 'stale',
          ${sql.raw(`${stale.claim}claim_until`)} = ${new Date(now.getTime() - 1000)}::timestamptz`,
      );
      expect(await job().claim(db, { limit: 10, now })).toEqual([]);
      expect(await demand(runtimeId)).toBe(true);
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(true);
      await connect(runtimeId);
      await job().claim(db, { limit: 10, now });
      const stuck = await db.execute<{ count: number }>(
        sql`SELECT count(*)::int AS count FROM ${sql.raw(stale.table)}
          WHERE ${sql.raw(`${stale.claim}claim_token`)} = 'stale'`,
      );
      expect(stuck.rows[0]?.count).toBe(0);
    },
  );

  it.each(sources)(
    "$name keeps claiming when no serving runtime is placeable",
    async ({ job, seed }) => {
      const { f, runtimeId } = await servedTask();
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, runtimeId));
      await seed(f);
      expect(await demand(runtimeId)).toBe(false);
      expect(await job().claim(db, { limit: 10, now })).toHaveLength(1);
    },
  );

  it("names the connected serving runtime over an asleep one", async () => {
    const { f, runtimeId: asleep } = await servedTask();
    const { runtimeId: connected } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    await connect(connected);
    await must(sources[0], "pr-reconcile source").seed(f);
    expect(await demand(connected)).toBe(true);
    expect(await demand(asleep)).toBe(false);
    expect(await createPrReconcileJob(db).claim(db, { limit: 10, now })).toHaveLength(1);
  });

  const quiet = (runtimeId: string) => isRuntimeQuiet(db, runtimeId, now);
  const liveUntil = new Date(now.getTime() + 60_000);
  /** Two connected runtimes serve the account; dispatch may pick either. */
  async function connectedServers() {
    const { f, runtimeId } = await servedTask();
    const { runtimeId: second } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    await connect(runtimeId);
    await connect(second);
    const outsider = await seedSchedulerRuntime(db, "in-flight-outsider", now);
    for (const id of [runtimeId, second, outsider.runtimeId]) expect(await quiet(id)).toBe(true);
    return { f, servers: [runtimeId, second], outsider: outsider.runtimeId };
  }
  async function expectBusy(servers: string[], outsider: string, busy: boolean) {
    for (const id of servers) {
      expect(await quiet(id)).toBe(!busy);
      expect(await hasRuntimeDueWork(db, id, now)).toBe(false);
    }
    expect(await quiet(outsider)).toBe(true);
  }

  it.each(retrySources)(
    "$name keeps every connected serving runtime awake while claimed",
    async ({ seed, stale }) => {
      const { f, servers, outsider } = await connectedServers();
      await seed(f);
      await db.execute(
        sql`UPDATE ${sql.raw(stale.table)} SET ${sql.raw(stale.due)} = NULL,
          ${sql.raw(`${stale.claim}claim_token`)} = 'live',
          ${sql.raw(`${stale.claim}claim_until`)} = ${liveUntil}::timestamptz`,
      );
      await expectBusy(servers, outsider, true);
      expect(
        await db.transaction((tx) => markRuntimeIdleIfQuiet(tx, must(servers[0], "server"), now)),
      ).toBe(false);
      await db.execute(
        sql`UPDATE ${sql.raw(stale.table)} SET ${sql.raw(`${stale.claim}claim_token`)} = NULL,
          ${sql.raw(`${stale.claim}claim_until`)} = NULL`,
      );
      await expectBusy(servers, outsider, false);
    },
  );

  it("a claimed project hook reconcile keeps its serving runtimes awake", async () => {
    const { f, servers, outsider } = await connectedServers();
    // Project creation arms the row; a claim nulls its due time.
    await db
      .insert(projectHookReconciles)
      .values({ projectId: f.projectId, claimToken: "live", claimUntil: liveUntil })
      .onConflictDoUpdate({
        target: projectHookReconciles.projectId,
        set: { dueAt: null, claimToken: "live", claimUntil: liveUntil },
      });
    await expectBusy(servers, outsider, true);
    await db.update(projectHookReconciles).set({ claimToken: null, claimUntil: null });
    await expectBusy(servers, outsider, false);
  });

  it("a leased base-branch provision keeps its serving runtimes awake", async () => {
    const { f, servers, outsider } = await connectedServers();
    const state = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
      "task state",
    );
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: f.taskId,
      originCycle: state.cycle,
      effectKind: "base_branch_provision",
      target: f.taskId,
      payload: { projectId: f.projectId },
      availableAt: now,
      state: "leased",
      leaseToken: "live",
      leaseExpiresAt: liveUntil,
    });
    await expectBusy(servers, outsider, true);
    await db
      .update(taskEffects)
      .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null });
    await expectBusy(servers, outsider, false);
  });

  it.each(["send", "reconcile"] as const)(
    "a forge outbox %s claim keeps its serving runtimes awake",
    async (phase) => {
      const { f, servers, outsider } = await connectedServers();
      const claim =
        phase === "send"
          ? { status: "sending" as const, claimToken: "live", claimExpiresAt: liveUntil }
          : {
              status: "unconfirmed" as const,
              reconcileClaimToken: "live",
              reconcileClaimExpiresAt: liveUntil,
            };
      await db.insert(integrationOutbox).values({
        accountId: f.accountId,
        projectId: f.projectId,
        taskId: f.taskId,
        subjectKind: "provider_projection",
        destination: { provider: "github" } as never,
        op: "post",
        payload: { op: "post", text: "CI failed" },
        idempotencyKey: ulid(),
        ...claim,
      });
      await expectBusy(servers, outsider, true);
      await db.execute(
        sql`UPDATE integration_outbox SET claim_token = NULL, claim_expires_at = NULL,
          reconcile_claim_token = NULL, reconcile_claim_expires_at = NULL`,
      );
      await expectBusy(servers, outsider, false);
    },
  );

  it.each([
    ["never checked", null],
    ["checked before the TTL", new Date(now.getTime() - FORGE_CI_ELIGIBILITY_TTL_MS - 1000)],
  ] as const)(
    "forge-ci-head-settle claims a %s head in the app without waking a sleeping runtime",
    async (_label, eligibleCheckedAt) => {
      const { f, runtimeId } = await servedTask();
      await must(
        sources.find((source) => source.name === "forge-ci-head-settle"),
        "forge source",
      ).seed(f);
      await db.update(forgeCiHeadStates).set({ eligibleCheckedAt });
      expect(await demand(runtimeId)).toBe(false);
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
      expect(await createForgeCiHeadJob(db).claim(db, { limit: 10, now })).toHaveLength(1);
    },
  );

  const closeTask = (taskId: string) =>
    db
      .update(taskStates)
      .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: now })
      .where(eq(taskStates.taskId, taskId));
  const source = (name: string) =>
    must(
      retrySources.find((candidate) => candidate.name === name),
      name,
    );
  const ownedSources = [
    {
      name: "pr-mergeability-recheck",
      due: sql`SELECT mergeability_next_check_at AS due, mergeability_claim_token AS token FROM artifacts`,
      job: () => createMergeabilityRecheckJob(db),
      link: () => Promise.resolve(),
    },
    {
      name: "forge-ci-head-settle",
      due: sql`SELECT due_at AS due, claim_token AS token FROM forge_ci_head_states`,
      job: () => createForgeCiHeadJob(db),
      link: async (f: Served) => {
        await db.update(forgeCiHeadStates).set({
          pendingAttempts: [{ attemptId: ulid(), taskId: f.taskId, projectId: f.projectId }],
        });
      },
    },
    {
      name: "provider-merge-binding-repair",
      due: sql`SELECT repair_due_at AS due, repair_claim_token AS token FROM provider_event_receipts`,
      job: () => createProviderMergeBindingRepairJob(db),
      // Its one repair episode is exhausted: the park would recheck daily.
      link: async () => {
        await db.update(providerEventReceipts).set({ repairRetryLastError: "retry_exhausted_24h" });
      },
    },
  ];
  it.each(ownedSources)(
    "$name of a closed task is retired at claim without running and is never wake demand",
    async ({ name, due, job, link }) => {
      const { f, runtimeId } = await servedTask();
      await source(name).seed(f);
      await link(f);
      expect(await demand(runtimeId)).toBe(true);
      await closeTask(f.taskId);
      expect(await demand(runtimeId)).toBe(false);
      expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
      expect(await job().claim(db, { limit: 10, now })).toEqual([]);
      expect((await db.execute<{ due: Date | null; token: string | null }>(due)).rows).toEqual([
        { due: null, token: null },
      ]);
    },
  );
  it("retires a legacy unknown-inventory head with a closed pending link, not an ownerless webhook", async () => {
    const { f } = await servedTask();
    await source("forge-ci-head-settle").seed(f);
    const [legacy] = await db
      .update(forgeCiHeadStates)
      .set({
        inventoryStatus: "unknown",
        pendingAttempts: [{ attemptId: ulid(), taskId: f.taskId, projectId: f.projectId }],
      })
      .returning();
    if (!legacy) throw new Error("legacy head fixture missing");
    const [ownerless] = await db
      .insert(forgeCiHeadStates)
      .values({
        accountId: legacy.accountId,
        provider: legacy.provider,
        host: legacy.host,
        forgeRepoId: legacy.forgeRepoId,
        headSha: "b".repeat(40),
        authority: legacy.authority,
        projectIds: legacy.projectIds,
        dueAt: now,
        observationRevision: 1,
      })
      .returning();
    await closeTask(f.taskId);
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 10, now })).toMatchObject([
      { id: ownerless?.id, observationRevision: 1 },
    ]);
    const [retired] = await db
      .select()
      .from(forgeCiHeadStates)
      .where(eq(forgeCiHeadStates.id, legacy.id));
    expect(retired).toMatchObject({ dueAt: null, claimToken: null, inventoryStatus: "unknown" });
  });

  it.each(["pending", "unmatched"] as const)(
    "a closed task's %s receipt gets one repair episode but no daily recheck",
    async (resolution) => {
      const { f, runtimeId } = await servedTask();
      await source("provider-merge-binding-repair").seed(f);
      if (resolution !== "pending")
        await db.update(providerEventReceipts).set({ resolution, resolvedAt: now });
      await closeTask(f.taskId);
      expect(await demand(runtimeId)).toBe(true);
      await connect(runtimeId);
      expect(
        await createProviderMergeBindingRepairJob(db).claim(db, { limit: 10, now }),
      ).toHaveLength(1);
      await db.update(providerEventReceipts).set({
        repairClaimToken: null,
        repairClaimUntil: null,
        repairDueAt: now,
        repairRetryLastError: "retry_exhausted_24h",
      });
      expect(await demand(runtimeId)).toBe(false);
      expect(await createProviderMergeBindingRepairJob(db).claim(db, { limit: 10, now })).toEqual(
        [],
      );
      expect((await db.select().from(providerEventReceipts))[0]?.repairDueAt).toBeNull();
      // The fence survives retirement, so a later re-arm (retention) is retired again.
      expect((await db.select().from(providerEventReceipts))[0]?.repairRetryLastError).toBe(
        "retry_exhausted_24h",
      );
      await db.update(providerEventReceipts).set({ repairDueAt: now });
      expect(await demand(runtimeId)).toBe(false);
      expect(await createProviderMergeBindingRepairJob(db).claim(db, { limit: 10, now })).toEqual(
        [],
      );
      expect(must((await db.select().from(providerEventReceipts))[0], "receipt")).toMatchObject({
        repairDueAt: null,
        repairClaimToken: null,
        repairRetryLastError: "retry_exhausted_24h",
      });
    },
  );
  it("a closed task's base-branch provision is neither held nor wake demand", async () => {
    const { f, runtimeId } = await servedTask();
    const state = must(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
      "task state",
    );
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: f.taskId,
      originCycle: state.cycle,
      effectKind: "base_branch_provision",
      target: f.taskId,
      payload: { projectId: f.projectId },
      availableAt: now,
    });
    const held = async () =>
      (
        await db.execute<{ held: boolean }>(
          sql`SELECT NOT ${repositoryEffectNotHeldSql(now)} AS held FROM task_effects`,
        )
      ).rows[0]?.held;
    expect(await held()).toBe(true);
    expect(await demand(runtimeId)).toBe(true);
    await closeTask(f.taskId);
    expect(await held()).toBe(false);
    expect(await demand(runtimeId)).toBe(false);
  });

  it("holds bound provision for a capable host even when a branch-only peer is live", async () => {
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "0");
    try {
      const { f, runtimeId: sleeper } = await servedTask();
      const { runtimeId: incumbent } = await createTestRuntime(db, { accountId: f.accountId });
      await connect(incumbent);
      const partial = [REPOSITORY_BOUND_BRANCHES_CAPABILITY];
      const capabilities = REPOSITORY_BOUND_PROVISION_CAPABILITIES;
      await db.update(runtimes).set({ capabilities: partial }).where(eq(runtimes.id, incumbent));
      await db
        .update(runtimes)
        .set({ capabilities: [...capabilities] })
        .where(eq(runtimes.id, sleeper));
      const state = must(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0],
        "task state",
      );
      const id = ulid();
      await db.insert(taskEffects).values({
        id,
        taskId: f.taskId,
        originCycle: state.cycle,
        effectKind: "base_branch_provision",
        target: "topic",
        payload: {
          projectId: f.projectId,
          branch: "topic",
          defaultBranch: "main",
          repoUrl: "https://github.com/o/r",
          bound: {
            remoteId: "test-remote",
            intentEventId: ulid(),
            repositoryOwner: {
              provider: "github",
              forgeOrigin: "https://github.com",
              repositoryId: "7",
            },
          },
        },
        availableAt: now,
      });
      const claim = () =>
        claimEffects(db, {
          lane: "db",
          effectIds: [id],
          kinds: ["base_branch_provision"],
          now,
          limit: 1,
        });
      expect(await hasRuntimeDueWork(db, sleeper, now)).toBe(false);
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      expect(await isRepositoryRuntimeWaitable(db, f.accountId, capabilities)).toBe(true);
      expect(await demand(incumbent)).toBe(false);
      expect(await demand(sleeper)).toBe(true);
      expect(await hasRuntimeDueWork(db, sleeper, now)).toBe(true);
      const [ranked] = (
        await db.execute<{ id: string }>(
          sql`SELECT ${repositoryServingRuntimeSql(sql`${f.accountId}`, sql`${incumbent}`, now, capabilities)} AS id`,
        )
      ).rows;
      expect(ranked?.id).toBe(sleeper);
      expect(await claim()).toEqual([]);

      // Reconnecting without signing-rule reads is not progress.
      await connect(sleeper);
      await db.update(runtimes).set({ capabilities: partial }).where(eq(runtimes.id, sleeper));
      expect(await isRepositoryRuntimeWaitable(db, f.accountId, capabilities)).toBe(false);
      expect(await hasRuntimeDueWork(db, sleeper, now)).toBe(false);
      expect(await claim()).toEqual([]);
      expect((await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0]).toMatchObject({
        attempts: 0,
        retryFirstFailedAt: null,
        state: "pending",
      });

      await db
        .update(runtimes)
        .set({ capabilities: [...capabilities] })
        .where(eq(runtimes.id, sleeper));
      expect(await claim()).toMatchObject([{ id, attempts: 1, state: "leased" }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("folded due external claim protocol", () => {
  beforeEach(seedRowFamilies);

  it("adds no statements for healthy folded claim observation and never calls a ledger gate", async () => {
    await writeDeadline(reviewNotifyColumns, must(ids.review, "review row"), now);
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    const externalAdmission = vi.fn(() => Promise.reject(new Error("healthy gate called")));
    const externalSettlement = vi.fn(() => Promise.resolve());
    try {
      await claimDueRows(db, { ...reviewNotifyColumns, now, limit: 1 });
      const baseline = counter.counts();
      expect(baseline.statements).toBe(5);
      await db
        .update(tasks)
        .set({
          reviewNotifyDueAt: now,
          reviewNotifyClaimToken: null,
          reviewNotifyClaimUntil: null,
        })
        .where(eq(tasks.id, String(ids.review)));
      counter.reset();
      const rows = await claimDueRows(db, {
        ...reviewNotifyColumns,
        now,
        limit: 1,
        externalObservation: sql<boolean>`false`,
        externalSuppressed: sql<boolean>`false`,
        externalAdmission,
        externalSettlement,
      });
      expect(rows).toHaveLength(1);
      expect(counter.counts()).toEqual(baseline);
      expect(externalAdmission).not.toHaveBeenCalled();
      expect(externalSettlement).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("returns a bounded suppressed candidate without assigning a claim", async () => {
    await writeDeadline(reviewNotifyColumns, must(ids.review, "review row"), now);
    const externalAdmission = vi.fn(() => Promise.reject(new Error("suppressed row claimed")));
    let settled = 0;
    const rows = await claimDueRows(db, {
      ...reviewNotifyColumns,
      now,
      limit: 1,
      externalObservation: sql<boolean>`true`,
      externalSuppressed: sql<boolean>`true`,
      externalAdmission,
      externalSettlement: (root, row) => {
        expect("$client" in root).toBe(true);
        expect(row.reviewNotifyClaimToken).toBeNull();
        expect(row.reviewNotifyClaimUntil).toBeNull();
        settled++;
        return Promise.resolve();
      },
    });
    expect(rows).toEqual([]);
    expect(settled).toBe(1);
    expect(externalAdmission).not.toHaveBeenCalled();
  });
});

it("gates the unc cloud sync job and isolates telemetry-only discovery from pending registration", async () => {
  const issuer = "https://localhost:9443";
  vi.stubEnv("E2E_DB", "pglite");
  vi.stubEnv("UNC_CLOUD_URL", issuer);
  vi.stubEnv("UNC_PUBLIC_URL", "http://localhost:8080");
  vi.stubEnv("UNC_CLOUD_ACCESS", "none");
  resetServerEnvCache();
  try {
    unregister = registerSchedulerDueWorkJobs(db);
    expect(registeredDueWorkJobs()).not.toContain("unc-cloud-sync");
    const veto = vi.spyOn(authExtensions, "uncCloudClientEnabled").mockReturnValue(false);
    vi.stubEnv("UNC_CLOUD_ACCESS", "runtimes");
    resetServerEnvCache();
    unregister = registerSchedulerDueWorkJobs(db);
    expect(registeredDueWorkJobs()).not.toContain("unc-cloud-sync");
    expect(await createUncCloudCapabilitiesJob(db).claim(db, { limit: 1 })).toEqual([]);
    expect(await db.select().from(uncCloudSync)).toEqual([]);
    veto.mockRestore();

    expect(
      await ensureRegistration(db, {
        transport: (url) =>
          Promise.resolve(
            new URL(url).pathname === UNC_CLOUD_PATHS.register
              ? Response.json(
                  {
                    client_id: "test-client",
                    client_secret: "secret",
                    registration_access_token: "rat",
                    registration_client_uri: `${issuer}${UNC_CLOUD_PATHS.register}/test-client`,
                  },
                  { status: 201 },
                )
              : Response.json({ error: "instance_unreachable" }, { status: 503 }),
          ),
      }),
    ).toEqual({ state: "registration_pending" });

    vi.stubEnv("UNC_CLOUD_ACCESS", "telemetry");
    vi.stubEnv("DO_NOT_TRACK", undefined);
    resetServerEnvCache();
    unregister = registerSchedulerDueWorkJobs(db);
    expect(registeredDueWorkJobs()).toContain("unc-cloud-sync");
    expect(registeredDueWorkJobs()).not.toContain("telemetry-heartbeat");

    const calls: string[] = [];
    const job = createUncCloudCapabilitiesJob(db, {
      transport: (url, init) => {
        calls.push(new URL(url).pathname);
        expect(new Headers(init?.headers).has("Authorization")).toBe(false);
        return Promise.resolve(
          Response.json({
            features: { account: true, runtimes: false, uncover: false },
            cloudRuntimeProtocolVersions: [],
            ttlSeconds: 86_400,
          }),
        );
      },
    });
    const [item] = await job.claim(db, { limit: 1 });
    const outcome = await executeDueWorkItem(job, must(item, "cloud sync claim"));
    expect("next" in outcome && outcome.next).toBeInstanceOf(Date);
    expect(calls).toEqual([UNC_CLOUD_PATHS.capabilities]);
    expect((await db.select().from(uncCloudSync))[0]?.lastAttemptAt).toBeInstanceOf(Date);
  } finally {
    vi.unstubAllEnvs();
    resetServerEnvCache();
  }
});
