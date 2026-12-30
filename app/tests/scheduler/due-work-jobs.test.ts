import { claimTestWebhookDelivery } from "../helpers/webhook-delivery-claim";
import { createHardDeletionCompletionJob } from "@/server/engine/hard-deletion";
import { runtimeDeferredValidationReadySql } from "@/server/engine/deferred-validation-sql";
import { createHash } from "node:crypto";
import {
  configureForgeAutomationFixture,
  forgeGithubComment,
  ingestForgeFixture,
} from "../helpers/forge-routing";
import { seedProjectGitToken } from "../helpers/secrets";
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
import { WEBHOOK_CLAIM_LEASE_MS } from "@/server/git/webhook-deliveries";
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
  emailOutbox,
  events,
  externalFailureCauses,
  githubAppInstallationReconciles,
  integrationInboxDeliveries,
  ownerNotificationIntents,
  pendingInputCancellations,
  canvasSyncRequests,
  pollGuardrailEpisodes,
  providerEventReceipts,
  tasks,
  validationFindings,
  webhookDeliveries,
  uncCloudSync,
} from "@/server/db/schema";
import { armPollGuardrailRetention } from "@/server/engine/poll-guardrails";
import * as quiescenceNudges from "@/server/engine/quiescence-nudges";
import { createTaskQuiescenceJob } from "@/server/engine/task-quiescence-job";
import { runQuiescenceForTask } from "../helpers/quiescence-job";
import { REMOTE_HOOK_LEASE_MS } from "@/server/git/remote-hook-jobs";
import { remoteHookDispatch } from "@/server/git/remote-hook-dispatch";
import { remoteHookFailureKey } from "@/server/git/remote-hook-failure";
import { finishWebhookDelivery } from "@/server/git/webhook-deliveries";
import { forgeDueAdmission, forgeDueCall, runForgeDueUnit } from "@/server/git/forge-retry";
import {
  claimDueRows,
  completeDueRow,
  executeDueWorkItem,
  registeredDueWorkJobs,
  registeredDueWorkPlanCases,
  runDueWorkJobBatch,
  startDueWorkRunner,
  type DueRowColumns,
  type DueWorkJob,
} from "@/server/scheduler/due-work";
import {
  checkRuntimeSafety,
  createUncCloudCapabilitiesJob,
  createProviderMergeBindingRepairJob,
  createTaskNotificationConditionsJob,
  registerSchedulerDueWorkJobs,
} from "@/server/scheduler/due-work-jobs";
import { PENDING_PLAN_CASES } from "../helpers/pending-plan-cases";
import {
  followupRepairColumns,
  notificationConditionColumns,
  nullRuntimeRepairColumns,
  ownerMaterializeColumns,
  pollRetentionColumns,
  reviewNotifyColumns,
  runtimeSafetyColumns,
  taskConditionColumns,
  validationRepairColumns,
} from "@/server/scheduler/due-work-columns";
import { armProviderMergeRepair, armTaskQuiescence } from "@/server/scheduler/due-work-producers";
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
  gitPushRequests,
  hardDeletionRequests,
  integrationLoopSeedDemands,
  integrationLoopSeedStates,
  integrationOutbox,
  members,
  pendingAgentInputs,
  projectGitRemotes,
  projectHookCleanups,
  projectHookReconciles,
  projectQuotaPolicyWork,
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
import {
  claimDueNotificationPushes,
  sendClaimedNotificationPush,
} from "@/server/notifications/push-sender";
import { hasRuntimeDueWork, isRuntimeQuiet, markRuntimeIdleIfQuiet } from "@/server/runtime/idle";
import {
  repositoryRuntimeWaitableSql,
  repositoryEffectNotHeldSql,
  repositoryServingRuntimeSql,
  runtimeRepositoryDemandSql,
} from "@/server/runtime/repository-reach";
import {
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
} from "@/server/runtime/protocol";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runSocketFreeEffects } from "@/server/task-state/effects/dispatcher";
import * as recoveryModule from "@/server/task-state/effects/recovery";
import * as documentApplicationModule from "@/server/engine/results/document-application-owner";
import { registerExternalEffectAdmission } from "@/server/external-failure/effects";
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

it("forwards the claim abort signal through a shared row job", async () => {
  const fixture = await scaffoldTask(db, { withWorker: false });
  await writeDeadline(taskConditionColumns, fixture.taskId, now);
  const controller = new AbortController();
  const reason = new Error("cancel row claim");
  controller.abort(reason);
  const job = createTaskNotificationConditionsJob(db);
  await expect(job.claim(db, { limit: 1, now }, controller.signal)).rejects.toBe(reason);
  expect((await metadata(taskConditionColumns, fixture.taskId))?.token).toBeNull();
});

it("returns a shared claim when the scheduled job's completion is owned by its handler", async () => {
  const fixture = await scaffoldTask(db, { withWorker: false });
  await db.insert(hardDeletionRequests).values({
    id: fixture.projectId,
    projectId: fixture.projectId,
    accountId: fixture.accountId,
    kind: "project",
    dueAt: now,
    retryAttempts: 6,
  });
  const job = createHardDeletionCompletionJob(db, () => {
    throw new Error("late release must not run the deletion handler");
  });
  const item = must((await job.claim(db, { limit: 1, now }))[0], "deletion claim");
  await job.complete();
  const read = () =>
    db.select().from(hardDeletionRequests).where(eq(hardDeletionRequests.id, fixture.projectId));
  expect((await read())[0]?.claimToken).toBe(item.row.claimToken);
  const expired = new Date(now.getTime() - 1);
  await db
    .update(hardDeletionRequests)
    .set({ claimUntil: expired })
    .where(eq(hardDeletionRequests.id, fixture.projectId));
  await db.transaction(async (tx) => {
    for (const release of job.release(item)) await release(tx);
  });
  expect((await read())[0]).toMatchObject({
    dueAt: now,
    claimToken: null,
    claimUntil: null,
    retryAttempts: 6,
  });
  const next = must((await job.claim(db, { limit: 1, now }))[0], "returned claim");
  expect(next.row.claimToken).not.toBe(item.row.claimToken);
});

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
      expect(await completeDueRow(db, { ...columns, id, token: first, now: later })).toBe(false);
      await writeDeadline(columns, id, later);
      expect(
        await completeDueRow(db, {
          ...columns,
          id,
          token: current,
          outcome: { next: new Date(later.getTime() + 5000) },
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
      "webhook-delivery-recovery",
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
      REMOTE_HOOK_LEASE_MS,
      WEBHOOK_CLAIM_LEASE_MS,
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
  it("expires settled installation receipts independently and leaves a live claim in place", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const now = new Date("2026-10-01T00:00:00Z");
      const createdAt = new Date(now.getTime() - 24 * 3600_000);
      const claim = (deliveryId: string) =>
        claimTestWebhookDelivery(db, {
          scope: "installation",
          installationId: "42",
          projectId: null,
          deliveryId,
          bodySha256: "a".repeat(64),
          event: "push",
          action: null,
        });
      const done = await claim("settled-app-delivery");
      const live = await claim("live-app-delivery");
      if (done.kind !== "claimed" || live.kind !== "claimed") throw new Error("Missing App claim");
      expect(
        await db.transaction((tx) => finishWebhookDelivery(tx, done.receiptId, done.claimToken)),
      ).toBe(true);
      await db
        .update(webhookDeliveries)
        .set({ createdAt })
        .where(eq(webhookDeliveries.id, done.receiptId));
      await db
        .update(webhookDeliveries)
        .set({ createdAt, leaseUntil: new Date(now.getTime() + 60_000) })
        .where(eq(webhookDeliveries.id, live.receiptId));
      const stop = registerSchedulerDueWorkJobs(db, { includePlanCatalog: true });
      try {
        expect(await runDueWorkJobBatch(db, "taskless-expiry", { now })).toMatchObject({
          claimed: 1,
          failed: 0,
        });
        expect(await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries)).toEqual([
          { id: live.receiptId },
        ]);
      } finally {
        stop();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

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

  it("retains unbound hook evidence and marks expired seed demands dirty", async () => {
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
          tables: ["integration_loop_seed_demands"],
          now,
        }),
      ).toMatchObject({ byTable: { integration_loop_seed_demands: 1 } });
      expect(await db.select().from(integrationLoopSeedStates)).toMatchObject([
        { schemaVersion: 0, catalogVersion: 0 },
      ]);
      const stop = registerSchedulerDueWorkJobs(db);
      try {
        expect(
          await runDueWorkJobBatch(db, "remote-hook-cleanup-expiry", {
            now: new Date(lease.getTime() + 1),
          }),
        ).toMatchObject({ failed: 0 });
        expect(await db.select().from(projectHookCleanups)).toMatchObject([
          { id: "expired-hook", hookId: "old-hook", providerDispatchLeaseUntil: lease },
        ]);
        expect(await db.select().from(hardDeletionRequests)).toMatchObject([
          { abandonedHooks: [] },
        ]);
      } finally {
        stop();
      }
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
  it("skips the modifying staged Forge claim on an empty explicit batch", async () => {
    unregister = registerSchedulerDueWorkJobs(db);
    const query = vi.spyOn(deliveryClaimClass().prototype, "query");
    try {
      expect(await runDueWorkJobBatch(db, "staged-forge-inbox-delivery")).toMatchObject({
        claimed: 0,
      });
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });
  it("every registered job's generic claim runs through its compiled DueClaim", async () => {
    // These explicit batches use an unlocked miss probe. Seed due work so the
    // compiled claim guard still exercises their modifying statements.
    const repository = { repoUrl: "https://github.com/acme/api", forgeRepoId: "7" };
    const fixture = await scaffoldTask(db, { withWorker: false, repository });
    const { projectId, accountId } = fixture;
    await seedProjectGitToken(db, fixture);
    await configureForgeAutomationFixture(db, fixture);
    const payload = forgeGithubComment("fixture reply <!-- unc:scheduler -->");
    expect(
      await ingestForgeFixture(db, {
        project: { id: projectId, accountId, ...repository, gitProvider: "github" },
        route: "project",
        event: "issue_comment",
        payload,
        deliveryId: ulid(),
        payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      }),
    ).toMatchObject({ outcome: "done" });
    const [delivery] = await db.select().from(integrationInboxDeliveries);
    expect(delivery?.status).toBe("pending");
    await db.insert(projectQuotaPolicyWork).values({ projectId, availableAt: new Date(0) });
    await db.insert(emailOutbox).values({
      id: ulid(),
      tag: "compiled-claim",
      toAddress: "scheduler@example.test",
      subject: "Expired test email",
      idempotencyKey: ulid(),
      dueAt: new Date(0),
      expiresAt: new Date(0),
    });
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
        if (name === "staged-forge-inbox-delivery") {
          expect(await runDueWorkJobBatch(db, name)).toMatchObject({
            claimed: 1,
            failed: 0,
            errors: [],
          });
          expect(await db.select().from(integrationInboxDeliveries)).toMatchObject([
            { id: delivery?.id, status: "settled" },
          ]);
        } else await runDueWorkJobBatch(db, name).catch(() => undefined);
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

  function registeredJob<T>(name: string): DueWorkJob<T> {
    const register = vi.spyOn(dueWorkModule, "registerDueWorkJob");
    try {
      unregister = registerSchedulerDueWorkJobs(db);
      const capture = register.mock.calls.find(([job]) => job.name === name);
      return must(capture, name)[0] as DueWorkJob<T>;
    } finally {
      register.mockRestore();
    }
  }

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
    const read = async () =>
      must(
        (
          await db
            .select()
            .from(resultInputInvalidationIntents)
            .where(eq(resultInputInvalidationIntents.id, id))
        )[0],
        "intent",
      );
    const job = registeredJob<typeof old>("result-input-invalidation");
    const entry = must(job.release?.(old)[0], "invalidation release");
    const release = () => db.transaction(entry);
    await db
      .update(resultInputInvalidationIntents)
      .set({ claimUntil: new Date(0) })
      .where(eq(resultInputInvalidationIntents.id, id));
    await release();
    expect(await read()).toMatchObject({
      claimToken: null,
      claimUntil: null,
      availableAt: old.intent.availableAt,
      attempts: old.intent.attempts,
    });
    const later = new Date(now.getTime() + 61_000);
    const current = must(
      (await claimResultInputInvalidationIntents(db, { limit: 1, now: later }))[0],
      "new claim",
    );
    expect(current.intent.claimToken).not.toBe(old.intent.claimToken);
    const replaced = await read();
    await release();
    expect(await read()).toEqual(replaced);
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
        sendAttempts: 2,
      }),
    );
    const old = must((await claimGitPushDeadlines(db, { limit: 1, now }))[0], "push claim");
    expect(old.row.deadlineAt).toEqual(now);
    const read = async () =>
      must((await db.select().from(gitPushRequests).where(eq(gitPushRequests.id, id)))[0], "push");
    const job = registeredJob<typeof old>("git-push-deadline");
    const entry = must(job.release?.(old)[0], "deadline release");
    const release = () => db.transaction(entry);
    await db
      .update(gitPushRequests)
      .set({ deadlineClaimUntil: new Date(0) })
      .where(eq(gitPushRequests.id, id));
    await release();
    expect(await read()).toMatchObject({
      deadlineAt: now,
      sendAttempts: old.row.sendAttempts,
      deadlineClaimToken: null,
      deadlineClaimUntil: null,
    });
    const later = new Date(now.getTime() + 61_000);
    const current = must(
      (await claimGitPushDeadlines(db, { limit: 1, now: later }))[0],
      "replacement push claim",
    );
    expect(current.row.deadlineClaimToken).not.toBe(old.row.deadlineClaimToken);
    const replaced = await read();
    await release();
    expect(await read()).toEqual(replaced);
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

  it("does not start an effect lease after its candidate probe outlives the claim watchdog", async () => {
    const task = must((await db.select().from(taskStates))[0], "task");
    const id = ulid();
    const attempts = 3;
    await db.insert(taskEffects).values({
      id,
      taskId: task.taskId,
      originCycle: task.cycle,
      effectKind: "provider_merge_reconcile",
      target: task.taskId,
      payload: {},
      availableAt: now,
      attempts,
    });
    const job = registeredJob<{
      effect: Awaited<ReturnType<typeof claimEffects>>[number];
      now?: Date;
    }>("socket-free-effects");
    unregister?.();
    const entered = barrier();
    const resume = barrier();
    const settled = barrier();
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    let firstProbe = true;
    const owner = new Proxy(db, {
      get(target, key, receiver) {
        if (key === "execute")
          return async (...args: Parameters<TestDb["execute"]>) => {
            const result = await target.execute(...args);
            if (firstProbe) {
              firstProbe = false;
              entered.release();
              await resume.wait;
            }
            return result;
          };
        return Reflect.get(target, key, receiver) as object;
      },
    });
    const claimCounts: { statements: number; transactions: number }[] = [];
    const run = vi.fn(job.run).mockResolvedValue({ next: null });
    unregister = dueWorkModule.registerDueWorkJob({
      ...job,
      async claim(...args) {
        const before = counter.counts();
        try {
          return await job.claim(...args);
        } finally {
          const after = counter.counts();
          claimCounts.push({
            statements: after.statements - before.statements,
            transactions: after.transactions - before.transactions,
          });
          settled.release();
        }
      },
      run,
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const expired = runDueWorkJobBatch(owner, job.name, { limit: 1, now }).catch(
      (error: Error) => error,
    );
    try {
      await entered.wait;
      await vi.advanceTimersByTimeAsync(dueWorkModule.DUE_WORK_CLAIM_WATCHDOG_MS);
      expect(await expired).toBeInstanceOf(Error);
      resume.release();
      await settled.wait;
      expect(claimCounts[0]).toEqual({ statements: 1, transactions: 0 });
      const read = () => db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect((await read())[0]).toMatchObject({ attempts, state: "pending", leaseToken: null });
      expect(run).not.toHaveBeenCalled();
      expect(await runDueWorkJobBatch(owner, job.name, { limit: 1, now })).toMatchObject({
        claimed: 1,
      });
      expect(claimCounts[1]).toEqual({ statements: 2, transactions: 0 });
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]?.[0].effect).toMatchObject({ id, attempts: attempts + 1 });
    } finally {
      resume.release();
      await settled.wait;
      vi.useRealTimers();
      restore();
    }
  });

  it("returns an expired unstarted effect but cannot change a replaced, dispatched or swept lease", async () => {
    const task = must((await db.select().from(taskStates))[0], "task");
    const id = ulid();
    const scope = eq(taskEffects.id, id);
    const read = async () => must((await db.select().from(taskEffects).where(scope))[0], "effect");
    await db.insert(taskEffects).values({
      id,
      taskId: task.taskId,
      originCycle: task.cycle,
      effectKind: "provider_merge_reconcile",
      target: task.taskId,
      payload: {},
      availableAt: now,
    });
    const job = registeredJob<{
      effect: Awaited<ReturnType<typeof claimEffects>>[number];
      now?: Date;
    }>("socket-free-effects");
    const first = must((await job.claim(db, { limit: 1, now }))[0], "first claim");
    const release = must(job.release?.(first)[0], "release");
    const gate = new Date(now.getTime() + 120_000);
    await db
      .update(taskEffects)
      .set({ retryNotBefore: gate, leaseExpiresAt: new Date(0) })
      .where(scope);
    await db.transaction(release);
    expect(await read()).toMatchObject({
      state: "pending",
      leaseToken: null,
      leaseExpiresAt: null,
      attemptState: "claimed",
      attempts: first.effect.attempts - 1,
      retryNotBefore: gate,
      availableAt: gate,
    });
    expect(await job.claim(db, { limit: 1, now })).toEqual([]);
    const second = must((await job.claim(db, { limit: 1, now: gate }))[0], "second claim");
    expect(second.effect.leaseToken).not.toBe(first.effect.leaseToken);
    const replacement = await read();
    await db.transaction(release);
    expect(await read()).toEqual(replacement);

    const releaseSecond = must(job.release?.(second)[0], "replacement release");
    await db
      .update(taskEffects)
      .set({ attemptState: "dispatched", dispatchedAt: now, leaseExpiresAt: new Date(0) })
      .where(scope);
    const dispatched = await read();
    await db.transaction(releaseSecond);
    expect(await read()).toEqual(dispatched);
    await recoveryModule.sweepExpiredLeases(db, { limit: 1, now: gate });
    const swept = await read();
    expect(swept.leaseToken).toBeNull();
    expect(swept.state).not.toBe(dispatched.state);
    await db.transaction(releaseSecond);
    expect(await read()).toEqual(swept);
  });

  it("lease recovery passes continue where the last one ran out of time", async () => {
    const task = must((await db.select().from(taskStates))[0], "task");
    const expire = async (hours: number) => {
      const id = ulid();
      await db.insert(taskEffects).values({
        id,
        taskId: task.taskId,
        originCycle: task.cycle,
        effectKind: "provider_merge_reconcile",
        target: id,
        payload: {},
        state: "leased",
        leaseToken: id,
        leaseExpiresAt: new Date(now.getTime() - hours * 3_600_000),
        attemptState: "claimed",
        attempts: 1,
        availableAt: now,
      });
      return id;
    };
    const leased = async () =>
      (await db.select().from(taskEffects).where(eq(taskEffects.state, "leased"))).map(
        ({ id }) => id,
      );
    const recover = recoveryModule.recoverExpiredEffectLeases;
    const positions = new Set<recoveryModule.SweepExpiredLeasesOptions["position"]>();
    const budget = vi
      .spyOn(recoveryModule, "recoverExpiredEffectLeases")
      .mockImplementation((connection, options) => {
        positions.add(options?.position);
        // No budget: every pass stops after one lease.
        return recover(connection, { ...options, budgetMs: 0 });
      });
    const retained = vi.spyOn(documentApplicationModule, "sweepRetainedResultDocumentApplications");
    unregister = registerSchedulerDueWorkJobs(db);
    const pass = () => runDueWorkJobBatch(db, "effect-lease-recovery", { limit: 4, now });
    try {
      await expire(2);
      const newer = await expire(1);
      retained.mockRejectedValueOnce(new Error("synthetic retained failure"));
      await expect(pass()).rejects.toThrow("retained_document_applications");
      expect(await leased()).toEqual([newer]);

      const oldest = await expire(3);
      await pass();
      expect(await leased()).toEqual([oldest]);
      const position = must([...positions][0], "shared position");
      expect(position.after?.id).toBe(newer);

      await pass();
      expect(await leased()).toEqual([oldest]);
      expect(position.after).toBeNull();

      position.after = { expiresAt: "-infinity", id: "" };
      const restore = registerExternalEffectAdmission("provider_merge_reconcile", () =>
        Promise.reject(new Error("synthetic admission failure")),
      );
      try {
        await expect(pass()).rejects.toThrow("expired_leases");
      } finally {
        restore();
      }
      expect(position.after).toBeNull();
      await pass();
      expect(await leased()).toEqual([]);
      expect(positions.size).toBe(1);
    } finally {
      retained.mockRestore();
      budget.mockRestore();
    }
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
    const outcome = await recoveryModule.sweepExpiredLeases(db, {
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
    await updateTaskPolicy(db, goal.taskId, {
      kind: "goal",
      projectId: task.projectId,
      remoteId: task.remoteId,
      baseBranch: task.baseBranch,
    });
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
    { kind: "queued-pass", wake: true },
    { kind: "queued-pass-paused", wake: false },
    { kind: "queued-pass-busy", wake: false },
    { kind: "queued-pass-retry", wake: false },
    { kind: "queued-pass-settled", wake: false },
    // The pending recycle has its own demand; the queued pass adds none.
    { kind: "queued-pass-recycle", wake: true },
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
    if (kind.startsWith("queued-pass")) {
      const pass = {
        kind: "result" as const,
        validatorAgentId: fixture.coordinator.id,
        requestedRoleId: fixture.coordinatorRoleId,
        requestedRoleSlug: "reviewer",
        requesterKind: "system" as const,
        purpose: "fresh" as const,
        isReverification: false,
      };
      const result = await seedSubmittedResult(db, fixture.taskId, "Ready for review");
      await seedValidationRound(db, fixture, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        status: kind === "queued-pass-settled" ? "settled" : "running",
        passes: [
          { ...pass, status: "queued" },
          ...(kind === "queued-pass-busy"
            ? [{ ...pass, status: "running" as const, purpose: "reverify" as const }]
            : []),
        ],
      });
      if (kind === "queued-pass-paused")
        await db
          .update(taskStates)
          .set({ pausedAt: now, pausedBy: fixture.userId })
          .where(eq(taskStates.taskId, fixture.taskId));
      if (kind === "queued-pass-retry" || kind === "queued-pass-recycle")
        await db
          .update(agents)
          .set(
            kind === "queued-pass-retry"
              ? { retryNotBefore: new Date(now.getTime() + 1) }
              : { validatorRecycleToken: `validator:${String(fixture.coordinator.id)}:recycle:0` },
          )
          .where(eq(agents.id, fixture.coordinator.id));
      const { rows } = await db.execute<{ ready: boolean }>(
        sql`SELECT ${runtimeDeferredValidationReadySql(session.runtimeId)} AS ready`,
      );
      expect(rows).toEqual([{ ready: kind === "queued-pass" }]);
    }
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
          seq: 1,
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
        const failed = await runQuiescenceForTask(db, { now, taskId: fixture.taskId });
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
        await runQuiescenceForTask(db, {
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
    expect((await runQuiescenceForTask(db, { now: later, taskId: child.taskId })).claimed).toBe(0);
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
  async function seedBindingReceipt(f: Served) {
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

    return id;
  }

  async function attachedRemote(f: Served) {
    return must(
      (
        await db
          .select()
          .from(projectGitRemotes)
          .where(eq(projectGitRemotes.projectId, f.projectId))
      )[0],
      "attached repository",
    );
  }

  async function hookTarget(f: Served) {
    const remote = await attachedRemote(f);
    return {
      accountId: f.accountId,
      projectId: f.projectId,
      remoteId: remote.id,
      provider: remote.gitProvider,
      forgeRepoId: must(remote.forgeRepoId, "repository identity"),
      origin: remote.origin,
      repoUrl: remote.repoUrl,
    };
  }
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

  it("uses the bound restore credential only after App coverage is withdrawn", async () => {
    const { f, runtimeId } = await servedTask();
    const target = await hookTarget(f);
    const integrationId = ulid();
    const app = {
      id: integrationId,
      accountId: f.accountId,
      provider: "github_app" as const,
      externalId: "42",
      displayName: "App",
      accessMode: "all_projects" as const,
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: f.userId,
        coverageSyncedAt: now.toISOString(),
        capabilities: {
          events: ["push"],
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          appPermissions: null,
          checkedAt: new Date().toISOString(),
        },
      },
      coverage: [{ repoId: target.forgeRepoId, key: "o/r", fullName: "o/r" }],
    } satisfies typeof accountIntegrations.$inferInsert;
    await db.insert(accountIntegrations).values(app);
    await db
      .update(runtimes)
      .set({ capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY] })
      .where(eq(runtimes.id, runtimeId));
    await db
      .update(projectGitRemotes)
      .set({ webhookCutoverIntegrationId: integrationId })
      .where(eq(projectGitRemotes.id, target.remoteId));
    await db
      .insert(projectHookReconciles)
      .values({ projectId: f.projectId, remoteId: target.remoteId, dueAt: now })
      .onConflictDoUpdate({ target: projectHookReconciles.remoteId, set: { dueAt: now } });
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);

    await db
      .update(accountIntegrations)
      .set({ coverage: [] })
      .where(eq(accountIntegrations.id, integrationId));
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(true);
    expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(false);
    const { credentialWitness } = await remoteHookDispatch.prepare(db, target);
    expect(credentialWitness.kind).toBe("git_pat");
    const key = remoteHookFailureKey(target, credentialWitness, "registerWebhook");
    const unrelated = ulid();
    await db.insert(externalFailureCauses).values({
      ...key,
      id: unrelated,
      blockedAt: now,
      credentialKey: "another-registrar",
    });
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(true);
    await db
      .update(externalFailureCauses)
      .set({ credentialKey: key.credentialKey })
      .where(eq(externalFailureCauses.id, unrelated));
    expect(await hasRuntimeDueWork(db, runtimeId, now)).toBe(false);
    expect(await isRuntimeQuiet(db, runtimeId, now)).toBe(true);
  });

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
        const claim = await claimTestWebhookDelivery(db, {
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

  it("arms binding repair without acquiring an external operation key", async () => {
    const { f } = await servedTask();
    const receiptId = await seedBindingReceipt(f);
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      await armProviderMergeRepair(db, { receiptId: receiptId }, { now });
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

  it("a claimed binding repair keeps serving runtimes awake without waking outsiders", async () => {
    const { f, servers, outsider } = await connectedServers();
    const id = await seedBindingReceipt(f);
    await db
      .update(providerEventReceipts)
      .set({
        repairDueAt: null,
        repairClaimToken: "live",
        repairClaimUntil: liveUntil,
      })
      .where(eq(providerEventReceipts.id, id));
    await expectBusy(servers, outsider, true);
    await db
      .update(providerEventReceipts)
      .set({
        repairClaimToken: null,
        repairClaimUntil: null,
      })
      .where(eq(providerEventReceipts.id, id));
    await expectBusy(servers, outsider, false);
  });

  it("a bound hook claim keeps only capable serving runtimes awake", async () => {
    const { f, servers, outsider } = await connectedServers();
    const { remoteId } = await hookTarget(f);
    for (const id of [...servers, outsider])
      await db
        .update(runtimes)
        .set({ capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY] })
        .where(eq(runtimes.id, id));
    await db
      .insert(projectHookReconciles)
      .values({ projectId: f.projectId, remoteId, claimToken: "live", claimUntil: liveUntil })
      .onConflictDoUpdate({
        target: projectHookReconciles.remoteId,
        set: { dueAt: null, claimToken: "live", claimUntil: liveUntil },
      });
    for (const id of servers) {
      expect(await quiet(id)).toBe(false);
      expect(await db.transaction((tx) => markRuntimeIdleIfQuiet(tx, id, now))).toBe(false);
    }
    expect(await quiet(outsider)).toBe(true);
    await db
      .update(projectHookReconciles)
      .set({ claimToken: null, claimUntil: null })
      .where(eq(projectHookReconciles.remoteId, remoteId));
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

  const closeTask = (taskId: string) =>
    db
      .update(taskStates)
      .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: now })
      .where(eq(taskStates.taskId, taskId));

  it.each(["pending", "unmatched"] as const)(
    "a closed task's %s receipt gets one repair episode but no daily recheck",
    async (resolution) => {
      const { f, runtimeId } = await servedTask();
      await seedBindingReceipt(f);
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
    const { f, runtimeId: sleeper } = await servedTask();
    const target = await hookTarget(f);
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
        repoUrl: target.repoUrl,
        bound: {
          remoteId: target.remoteId,
          intentEventId: ulid(),
          repositoryOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: target.forgeRepoId,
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
    const waitable = await db.execute<{ waitable: boolean }>(
      sql`SELECT ${repositoryRuntimeWaitableSql(sql`${f.accountId}`, undefined, capabilities)} AS waitable`,
    );
    expect(waitable.rows[0]?.waitable).toBe(true);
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

    // What a sleeping host last reported says nothing about its next
    // connection: it is woken, and still claims nothing while asleep.
    for (const stored of [[], partial]) {
      await db.update(runtimes).set({ capabilities: stored }).where(eq(runtimes.id, sleeper));
      expect(await demand(sleeper)).toBe(true);
      expect(await hasRuntimeDueWork(db, sleeper, now)).toBe(true);
      expect(await demand(incumbent)).toBe(false);
      expect(await claim()).toEqual([]);
    }

    // Reconnecting without signing-rule reads is not progress.
    await connect(sleeper);
    await db.update(runtimes).set({ capabilities: partial }).where(eq(runtimes.id, sleeper));
    const reconnectWaitable = await db.execute<{ waitable: boolean }>(
      sql`SELECT ${repositoryRuntimeWaitableSql(sql`${f.accountId}`, undefined, capabilities)} AS waitable`,
    );
    expect(reconnectWaitable.rows[0]?.waitable).toBe(false);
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
