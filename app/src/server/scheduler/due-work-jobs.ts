import { scalarHookOwner } from "@/server/git/forge-due-sql";
import { withDbRetry as retryInstallationCompletion } from "@/server/db/retry";
import { lockLiveInstallationClaim, liveDeadline } from "@/server/git/github-app/reconcile-pending";
import {
  expiredTaskRetentionCleanupWitnessesSql,
  reapTaskRetentionProofRows,
  retiredTaskRetentionGuardsSql,
} from "@/server/db/task-retention-witness";
import {
  expiredBlockedTaskRetentionWitnessesSql,
  sweepExpiredTaskRetentionWitnesses,
} from "@/server/db/task-retention-components";
import { storageMaintenancePlanCases } from "@/server/storage/maintenance";
import { retainedDocumentApplicationCandidatesQuery } from "@/server/engine/results/document-application-owner";
import { runtimeEffectDueSql } from "./runtime-probes";
import { pendingInputCancellationDeadlineSql } from "@/server/engine/pending-input-cancellations";
import {
  taskRepositoryExecutionEnabled,
  taskRowRepositoryLaunchAllowedSql,
} from "@/server/git/task-repository";
import {
  runUncCloudCapabilities,
  UNC_CLOUD_SYNC_LEASE_MS,
  uncCloudCapabilitiesJobEnabled,
} from "@/server/unc-cloud/capabilities";
import type { UncCloudRegistrationOptions } from "@/server/unc-cloud/registration";
import { seedUncCloudSync } from "@/server/unc-cloud/sync-row";
import { currentTelemetryEnv, telemetryEnvState } from "@/server/telemetry/env";
import {
  runTelemetryHeartbeat,
  seedTelemetryHeartbeat,
  type TelemetryRunOptions,
} from "@/server/telemetry/schedule";
import { createAccountKeyResealJob } from "@/server/engine/account-key-reseal";
import { e2eFixturesEnabled, repositoryCutoverFixture } from "@/lib/e2e-mode";
import { isRetryEnabledSql, quotaAutoResumeForProjectSql } from "@/server/db/agent-retry";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  agents,
  artifacts,
  events,
  githubAppInstallationReconciles,
  memoryGraphWork,
  ownerNotificationIntents,
  pollGuardrailEpisodes,
  projectWebhookReconciles,
  providerEventReceipts,
  prReconciles,
  runtimes,
  storageMaintenance,
  telemetryHeartbeat,
  uncCloudSync,
  tasks,
  taskStates,
  userNotifications,
} from "@/server/db/schema";
import {
  EMAIL_OUTBOX_LEASE_MS,
  emailOutboxColumns,
  runEmailOutboxRow,
} from "@/server/email/outbox";
import { emailExternalObservation, emailExternalSuppressed } from "@/server/email/failure-policy";
import { serverEnv } from "@/env/server";
import { compiledClockArg, timestamptzArg } from "@/server/db/clock-arg";
import { compiledSql, type SqlArgs } from "@/server/db/compiled-sql";
import * as ciReconcileModule from "@/server/engine/ci-demand-transfer";
import * as followupRepairModule from "@/server/engine/followup-repair";
import {
  createForkSlotAdmissionJob,
  createForkSpawnReissueJob,
} from "@/server/engine/fork-spawn-reissue";
import * as gitPushRequestsModule from "@/server/engine/git-push-requests";
import * as goalBridgeModule from "@/server/engine/goal-bridge";
import { createHandoffReturnJob } from "@/server/engine/handoff-notices";
import { createHardDeletionCompletionJob } from "@/server/engine/hard-deletion";
import * as lostRuntimeCommandsModule from "@/server/engine/lost-runtime-commands";
import * as connectionLeaseExpiryModule from "@/server/runtime/connection-lease-expiry";
import { createMcpOAuthRefreshRetryJob } from "@/server/engine/mcp-oauth-refresh-retry";
import type { MemoryGraphRefreshDependencies } from "@/server/engine/memory/embedding/graph-refresh";
import * as graphRefreshModule from "@/server/engine/memory/embedding/graph-refresh";
import { readChunkGraphClaim } from "@/server/engine/memory/embedding/graph-refresh";
import * as mergeabilityRecheckModule from "@/server/engine/mergeability-recheck";
import { createPatHostRetirementJob } from "@/server/engine/pat-host-retirement";
import * as pendingInputOutboxModule from "@/server/engine/pending-input-outbox";
import * as recycleWedgedCleanupRepairModule from "@/server/engine/recycle-wedged-cleanup-repair";
import * as resultPublicationRequestModule from "@/server/engine/results/publication-request";
import * as pollGuardrailsModule from "@/server/engine/poll-guardrails";
import * as prReconcileModule from "@/server/engine/pr-reconcile";
import {
  publishProjectQuotaPolicyPage,
  quotaPolicyWorkColumns,
} from "@/server/engine/project-quota-policy";
import * as inputInvalidationIntentsModule from "@/server/engine/results/input-invalidation-intents";
import * as providerMergeBindingRepairModule from "@/server/engine/results/provider-merge-binding-repair";
import * as conversationRetentionModule from "@/server/engine/retention/conversation-retention";
import * as taskDataRetentionModule from "@/server/engine/retention/task-data-retention";
import * as reviewNotifyModule from "@/server/engine/review-notify";
import {
  routedStartCandidatesQuery,
  startRoutedTaskBatch,
  type RoutedStartCursor,
} from "@/server/engine/routed-task-start";
import { runtimeTaskEligibilitySql } from "@/server/engine/runtime-pinning";
import * as spawnRepairModule from "@/server/engine/spawn-repair";
import * as strandedAgentsModule from "@/server/engine/stranded-agents";
import {
  strandedRecycleCandidateSql,
  strandedRepairCandidateSql,
} from "@/server/engine/stranded-agents";
import { createTaskQuiescenceJob } from "@/server/engine/task-quiescence-job";
import * as validationCancellationRepairModule from "@/server/engine/validation-cancellation-repair";
import { createExternalFailureUnblockSweepJob } from "@/server/external-failure/unblock-sweep";
import { forgeDueAdmission } from "@/server/git/forge-retry";
import * as installationLifecycleModule from "@/server/git/github-app/installation-lifecycle";
import type { SyncInstallationInput } from "@/server/git/github-app/installation-sync";
import {
  createGithubAppCutoverConsumerJob,
  createProjectHookCleanupJob,
  createProjectHookReconcileJob,
} from "@/server/git/github-app/project-cutover";
import * as projectWebhookReconcileModule from "@/server/git/project-webhook-reconcile";
import { pendingIntegrationChangeQuery } from "@/server/integrations/change-events";
import { createWebhookDeliveryRecoveryJob } from "@/server/git/webhook-delivery-recovery";
import { createForgeCiHeadJob } from "@/server/integrations/forge/ci-settle";
import { createForgeTagConfirmationJob } from "@/server/integrations/forge/tag-confirmation";
import { createIntegrationDeliveryFailuresJob } from "@/server/integrations/outbound/delivery-failures";
import { registerIntegrationOutboxJobs } from "@/server/integrations/outbound/processor";
import { createIntegrationOutboxRetentionJob } from "@/server/integrations/outbound/retention";
import { createIntegrationLoopSeedJob } from "@/server/integrations/routing/loop-seeds";
import { registerIntegrationMailboxJob } from "@/server/integrations/routing/mailbox";
import { registerIntegrationRoutingJobs } from "@/server/integrations/routing/processor";
import { createIntegrationRetentionJob } from "@/server/integrations/routing/retention";
import { createScheduleTickJob } from "@/server/integrations/schedule/due-work";
import { registerSlackDueWorkJobs } from "@/server/integrations/slack/due-work";
import { createTasklessExpiryJob, tasklessExpiryEnabled } from "./taskless-expiry";
import { createMcpConfigDeliveryJob } from "@/server/mcp/live-config";
import * as pushSenderModule from "@/server/notifications/push-sender";
import * as taskConditionReconciliationModule from "@/server/notifications/task-condition-reconciliation";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import {
  repositoryReachAccounts,
  repositoryRuntimeNotHeldSql,
} from "@/server/runtime/repository-reach";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { runStorageMaintenance, seedStorageMaintenance } from "@/server/storage/maintenance";
import * as claimModule from "@/server/task-state/effects/claim";
import * as dispatcherModule from "@/server/task-state/effects/dispatcher";
import { ensureExternalEffectsRegistered } from "@/server/task-state/effects/external";
import { SERVICE_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import * as recoveryModule from "@/server/task-state/effects/recovery";
import type { SQL } from "drizzle-orm";
import { eq, isNull, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type {
  DueRow,
  DueRowColumns,
  DueRowKey,
  DueWorkJob,
  DueWorkOutcome,
  DueWorkPassJob,
} from "./due-work";
import {
  claimDueRows,
  completeDueRow,
  defineDueClaim,
  dueWorkOutcome,
  registerDueWorkJob,
  registerDueWorkPassJob,
  registerRuntimePlanCase,
  type DueClaimDefinition,
} from "./due-work";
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
} from "./due-work-columns";
import { recoverMemoryGraphWork, recoverMemoryGraphWorkSql } from "./due-work-producers";
import { dueWorkTime } from "./due-work-time";
import { pinnedArchiveReceiptSql } from "@/server/git/pinned-archive-provenance";
import { memoryWorkBudget } from "./memory-work-budget";
import { requestDispatch } from "./wakeups";
import {
  orphanedTaskDocumentCandidatesQuery,
  releasedDocumentCandidatesQuery,
  sweepReleasedDocuments,
} from "@/server/engine/documents";

export {
  followupRepairColumns,
  notificationConditionColumns,
  nullRuntimeRepairColumns,
  ownerMaterializeColumns,
  pollRetentionColumns,
  reviewNotifyColumns,
  runtimeSafetyColumns,
  taskConditionColumns,
  validationRepairColumns,
} from "./due-work-columns";
export { dueWorkTime } from "./due-work-time";

export const providerMergeRepairColumns = {
  externalAdmission: (
    db: AppDbOrTx,
    row: typeof providerEventReceipts.$inferSelect,
    options: { now: Date },
  ) => forgeDueAdmission(db, "provider_event_receipts", row.id, options.now),
  table: providerEventReceipts,
  idColumn: providerEventReceipts.id,
  dueColumn: providerEventReceipts.repairDueAt,
  retryAttemptsColumn: providerEventReceipts.repairRetryAttempts,
  retryNotBeforeColumn: providerEventReceipts.repairRetryNotBefore,
  retryLastErrorColumn: providerEventReceipts.repairRetryLastError,
  retryFirstFailedAtColumn: providerEventReceipts.repairRetryFirstFailedAt,
  retryGaveUpAtColumn: providerEventReceipts.repairRetryGaveUpAt,
  // A pending receipt keeps reviving its reconcile, so exhaustion rechecks daily.
  retryExhaustedRecheckMs: RETRY_GIVE_UP_MS,
  claimTokenColumn: providerEventReceipts.repairClaimToken,
  rowLock: "update" as const,
  claimUntilColumn: providerEventReceipts.repairClaimUntil,
};

export const taskDataRetentionColumns = {
  table: tasks,
  fields: ["id", "projectId", "taskDataRetentionClaimToken"] as const,
  idColumn: tasks.id,
  dueColumn: tasks.taskDataRetentionDueAt,
  retryAttemptsColumn: tasks.taskDataRetentionRetryAttempts,
  retryNotBeforeColumn: tasks.taskDataRetentionRetryNotBefore,
  retryLastErrorColumn: tasks.taskDataRetentionRetryLastError,
  retryFirstFailedAtColumn: tasks.taskDataRetentionRetryFirstFailedAt,
  retryGaveUpAtColumn: tasks.taskDataRetentionRetryGaveUpAt,
  // Deferrals clear on their own (provider settlement, lease expiry), so exhaustion rechecks daily.
  retryExhaustedRecheckMs: RETRY_GIVE_UP_MS,
  claimTokenColumn: tasks.taskDataRetentionClaimToken,
  // oxlint-disable-next-line unc/no-task-row-for-update -- Retention deletes task data and blocks task-referencing inserts.
  rowLock: "update" as const,
  claimUntilColumn: tasks.taskDataRetentionClaimUntil,
};
export const conversationRetentionColumns = {
  table: tasks,
  fields: ["id", "projectId", "conversationRetentionClaimToken"] as const,
  idColumn: tasks.id,
  dueColumn: tasks.conversationRetentionDueAt,
  retryAttemptsColumn: tasks.conversationRetentionRetryAttempts,
  retryNotBeforeColumn: tasks.conversationRetentionRetryNotBefore,
  retryLastErrorColumn: tasks.conversationRetentionRetryLastError,
  retryFirstFailedAtColumn: tasks.conversationRetentionRetryFirstFailedAt,
  retryGaveUpAtColumn: tasks.conversationRetentionRetryGaveUpAt,
  claimTokenColumn: tasks.conversationRetentionClaimToken,
  rowLock: TASK_ROW_LOCK,
  claimUntilColumn: tasks.conversationRetentionClaimUntil,
};

export const ciReconcileColumns = {
  table: artifacts,
  idColumn: artifacts.id,
  dueColumn: artifacts.ciNextCheckAt,
  retryAttemptsColumn: artifacts.ciRetryAttempts,
  retryNotBeforeColumn: artifacts.ciRetryNotBefore,
  retryLastErrorColumn: artifacts.ciRetryLastError,
  retryFirstFailedAtColumn: artifacts.ciRetryFirstFailedAt,
  retryGaveUpAtColumn: artifacts.ciRetryGaveUpAt,
  claimTokenColumn: artifacts.ciClaimToken,
  rowLock: "update" as const,
  claimUntilColumn: artifacts.ciClaimUntil,
};
export const mergeabilityRecheckColumns = {
  externalAdmission: (db: AppDbOrTx, row: typeof artifacts.$inferSelect, options: { now: Date }) =>
    forgeDueAdmission(db, "artifacts", row.id, options.now),
  table: artifacts,
  idColumn: artifacts.id,
  dueColumn: artifacts.mergeabilityNextCheckAt,
  retryAttemptsColumn: artifacts.mergeabilityRetryAttempts,
  retryNotBeforeColumn: artifacts.mergeabilityRetryNotBefore,
  retryLastErrorColumn: artifacts.mergeabilityRetryLastError,
  retryFirstFailedAtColumn: artifacts.mergeabilityRetryFirstFailedAt,
  retryGaveUpAtColumn: artifacts.mergeabilityRetryGaveUpAt,
  claimTokenColumn: artifacts.mergeabilityClaimToken,
  rowLock: "update" as const,
  claimUntilColumn: artifacts.mergeabilityClaimUntil,
};

export const prReconcileColumns = {
  externalAdmission: (
    db: AppDbOrTx,
    row: typeof prReconciles.$inferSelect,
    options: { now: Date },
  ) => forgeDueAdmission(db, "pr_reconciles", row.id, options.now),
  table: prReconciles,
  idColumn: prReconciles.id,
  dueColumn: prReconciles.dueAt,
  claimTokenColumn: prReconciles.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: prReconciles.claimUntil,
  retryAttemptsColumn: prReconciles.retryAttempts,
  retryNotBeforeColumn: prReconciles.retryNotBefore,
  retryLastErrorColumn: prReconciles.retryLastError,
  retryFirstFailedAtColumn: prReconciles.retryFirstFailedAt,
  retryGaveUpAtColumn: prReconciles.retryGaveUpAt,
};
export function createPrReconcileJob(db: AppDb) {
  const job = rowJob(db, {
    name: "pr-reconcile",
    columns: prReconcileColumns,
    id: (row) => row.id,
    token: (row) => row.claimToken,
    predicate: (now) => repositoryRuntimeNotHeldSql(repositoryReachAccounts.prReconcile, now),
    concurrency: 2,
    leaseMs: 180_000,
    run: async (row, now) => prReconcileModule.runPrReconcile(db, row, now),
  });
  return {
    ...job,
    // A lost owner-prefix race rolls the claim back with its demand intact; a later poll retries.
    claim: async (...args: Parameters<typeof job.claim>) => {
      try {
        return await job.claim(...args);
      } catch (error) {
        if (!(error instanceof Error && prReconcileModule.isPrOwnerSuperseded(error))) throw error;
        console.info("[pr-reconcile] admission superseded", { reason: "owner" });
        return [];
      }
    },
  };
}

export function createProviderMergeBindingRepairJob(db: AppDb) {
  return rowJob(db, {
    name: "provider-merge-binding-repair",
    columns: providerMergeRepairColumns,
    id: (r) => r.id,
    token: (r) => r.repairClaimToken,
    // Pinned reconciliation and exact poll repair use stored provenance, not a scalar runtime.
    predicate: (now) => sql`(
      ${pinnedArchiveReceiptSql(sql`${providerEventReceipts.id}`, sql`${providerEventReceipts.taskId}`)}
      OR ${repositoryRuntimeNotHeldSql(repositoryReachAccounts.providerEventReceipt, now)}
    )`,
    run: async (r, now) =>
      providerMergeBindingRepairModule.runProviderMergeBindingRepair(db, r, {
        now,
        log: (message) => {
          console.warn(`[provider-result-repair] ${message}`);
        },
      }),
  });
}

export function createCiDemandTransferJob(db: AppDb, deps: { now?: () => Date } = {}) {
  return rowJob(db, {
    name: "ci-demand-transfer",
    columns: ciReconcileColumns,
    leaseMs: 300_000,
    id: (row) => row.id,
    token: (row) => row.ciClaimToken,
    clock: deps.now,
    run: async (row, now) =>
      ciReconcileModule.transferArtifactCiDemand(db, row.id, now, row.ciClaimToken ?? undefined),
  });
}

export function createMergeabilityRecheckJob(db: AppDb, deps: { now?: () => Date } = {}) {
  return rowJob(db, {
    name: "pr-mergeability-recheck",
    columns: mergeabilityRecheckColumns,
    predicate: (now) => repositoryRuntimeNotHeldSql(repositoryReachAccounts.artifact, now),
    id: (row) => row.id,
    token: (row) => row.mergeabilityClaimToken,
    clock: deps.now,
    run: async (row, now) => mergeabilityRecheckModule.runMergeabilityRecheck(db, row, now),
  });
}

interface ClaimedItem<T> {
  row: T;
  now?: Date;
}
interface RowJobOptions<T extends PgTable, K extends DueRowKey<T>> {
  name: string;
  columns: DueRowColumns<T, K>;
  token: (row: DueRow<T, K>) => string | null;
  id: (row: DueRow<T, K>) => string | number;
  /** Extra claim predicate; a function receives the claim's clock. */
  predicate?: SQL | ((now?: Date | SQL) => SQL);
  /** Claim parts beyond the columns, such as variant-built external policy. */
  claim?: Pick<
    DueClaimDefinition<T, K>,
    | "externalObservation"
    | "externalSuppressed"
    | "limitOrderedRanges"
    | "probeExtraPredicate"
    | "variant"
  >;
  claimPlanVariants?: () => readonly string[];
  pollMs?: number;
  concurrency?: number;
  drainBacklog?: boolean;
  leaseMs?: number;
  clock?: () => Date;
  completionOwnerLock?: "skip";
  completionDeadline?: (
    tx: AppDbOrTx,
    row: DueRow<T, K>,
    outcome: DueWorkOutcome,
    now?: Date,
  ) => Promise<DueWorkOutcome>;
  run: (row: DueRow<T, K>, now?: Date) => Promise<DueWorkOutcome | Date | null | undefined>;
}

function rowJob<T extends PgTable, K extends DueRowKey<T> = DueRowKey<T>>(
  db: AppDb,
  options: RowJobOptions<T, K>,
): DueWorkJob<ClaimedItem<DueRow<T, K>>> {
  const predicate = options.predicate;
  const claim = defineDueClaim<T, K>({
    ...options.columns,
    name: options.name,
    ...(predicate === undefined
      ? {}
      : { extraPredicate: typeof predicate === "function" ? (now) => predicate(now) : predicate }),
    ...options.claim,
  });
  return {
    planCases: () =>
      claim.planCases({
        limit: options.concurrency ?? 4,
        leaseMs: options.leaseMs,
        variants: options.claimPlanVariants?.(),
      }),
    name: options.name,
    pollMs: options.pollMs ?? 1000,
    concurrency: options.concurrency ?? 4,
    drainBacklog: options.drainBacklog,
    claim: async (connection, { limit, now }) =>
      (await claimDueRows(connection, claim, { limit, now, leaseMs: options.leaseMs })).map(
        (row) => ({ row, now }),
      ),
    run: async ({ row, now }) => dueWorkOutcome(await options.run(row, options.clock?.() ?? now)),
    complete: async ({ row, now }, outcome) => {
      const token = options.token(row);
      if (!token) throw new Error(`${options.name}: claim token missing`);
      const at = options.clock?.() ?? now;
      if (options.completionDeadline) {
        const deadline = options.completionDeadline;
        await db.transaction(async (tx) => {
          const settledOutcome = await deadline(tx, row, outcome, at);
          await completeDueRow(tx, {
            ...options.columns,
            id: options.id(row),
            token,
            now: at,
            ownerLock: options.completionOwnerLock,
            outcome: settledOutcome,
          });
        });
      } else {
        await completeDueRow(db, {
          ...options.columns,
          id: options.id(row),
          token,
          now: at,
          ownerLock: options.completionOwnerLock,
          outcome,
        });
      }
    },
  };
}

export function createReviewReadyNotificationJob(db: AppDb, machine = false) {
  return rowJob(db, {
    name: "review-ready-notification",
    columns: reviewNotifyColumns,
    id: (r) => r.id,
    token: (r) => r.reviewNotifyClaimToken,
    completionOwnerLock: "skip",
    run: (r, now) => reviewNotifyModule.runReviewNotificationJob(db, r, now, machine),
  });
}

export function createTaskNotificationConditionsJob(db: AppDb) {
  return rowJob(db, {
    name: "task-notification-conditions",
    columns: taskConditionColumns,
    id: (r) => r.id,
    token: (r) => r.conditionCheckClaimToken,
    completionOwnerLock: "skip",
    run: async (r) => {
      if (!r.conditionCheckClaimToken) return null;
      return taskConditionReconciliationModule.repairTaskNotificationCandidate(
        db,
        { taskId: r.id, cursor: r.id, notificationId: null },
        { taskClaimToken: r.conditionCheckClaimToken },
      );
    },
  });
}

/** Sends queued email; the row's idempotency key is reused on every retry. */
export function createEmailOutboxJob(db: AppDb) {
  return rowJob(db, {
    name: "email-outbox",
    concurrency: 4,
    leaseMs: EMAIL_OUTBOX_LEASE_MS,
    columns: emailOutboxColumns,
    claimPlanVariants: () => [...new Set(["none", "log", "smtp", serverEnv().EMAIL_BACKEND])],
    claim: {
      // The backend names the failure scope, so each backend has its own statement.
      variant: () => serverEnv().EMAIL_BACKEND,
      externalObservation: (_now, backend) => emailExternalObservation(backend),
      externalSuppressed: (_now, backend) => emailExternalSuppressed(backend),
    },
    id: (row) => row.id,
    token: (row) => row.claimToken,
    run: (row, now) => runEmailOutboxRow(db, row, now),
  });
}

export const storageMaintenanceColumns = {
  table: storageMaintenance,
  idColumn: storageMaintenance.id,
  dueColumn: storageMaintenance.dueAt,
  claimTokenColumn: storageMaintenance.claimToken,
  claimUntilColumn: storageMaintenance.claimUntil,
  retryAttemptsColumn: storageMaintenance.retryAttempts,
  retryNotBeforeColumn: storageMaintenance.retryNotBefore,
  retryLastErrorColumn: storageMaintenance.retryLastError,
  rowLock: "update",
} satisfies DueRowColumns<typeof storageMaintenance>;

export function createStorageMaintenanceJob(db: AppDb) {
  const job = rowJob(db, {
    name: "file-storage-maintenance",
    concurrency: 1,
    pollMs: 5000,
    leaseMs: 10 * 60 * 1000,
    columns: storageMaintenanceColumns,
    id: (row) => row.id,
    token: (row) => row.claimToken,
    run: (row) => runStorageMaintenance(db, { token: row.claimToken ?? "" }),
  });
  return {
    ...job,
    planCases: () => [...job.planCases(), ...storageMaintenancePlanCases()],
    claim: async (...args: Parameters<typeof job.claim>) => {
      await seedStorageMaintenance(db);
      return job.claim(...args);
    },
  };
}

export function createTelemetryHeartbeatJob(db: AppDb, options: TelemetryRunOptions = {}) {
  const job = rowJob(db, {
    name: "telemetry-heartbeat",
    concurrency: 1,
    pollMs: 60_000,
    leaseMs: 10 * 60_000,
    columns: {
      table: telemetryHeartbeat,
      idColumn: telemetryHeartbeat.id,
      dueColumn: telemetryHeartbeat.dueAt,
      claimTokenColumn: telemetryHeartbeat.claimToken,
      claimUntilColumn: telemetryHeartbeat.claimUntil,
      retryAttemptsColumn: telemetryHeartbeat.retryAttempts,
      retryNotBeforeColumn: telemetryHeartbeat.retryNotBefore,
      retryLastErrorColumn: telemetryHeartbeat.retryLastError,
      rowLock: "update",
    },
    id: (row) => row.id,
    token: (row) => row.claimToken,
    run: (row, now) => runTelemetryHeartbeat(db, row, { ...options, now }),
  });
  return {
    ...job,
    claim: async (connection: AppDb, claimOptions: Parameters<typeof job.claim>[1]) => {
      if (!telemetryEnvState(options.env ?? currentTelemetryEnv()).enabled) return [];
      const now = options.now ?? claimOptions.now;
      await seedTelemetryHeartbeat(db, now);
      return job.claim(connection, { ...claimOptions, now });
    },
  };
}

export function createUncCloudCapabilitiesJob(
  db: AppDb,
  options: UncCloudRegistrationOptions = {},
) {
  const job = rowJob(db, {
    name: "unc-cloud-sync",
    concurrency: 1,
    pollMs: 60_000,
    leaseMs: UNC_CLOUD_SYNC_LEASE_MS,
    columns: {
      table: uncCloudSync,
      idColumn: uncCloudSync.id,
      dueColumn: uncCloudSync.dueAt,
      claimTokenColumn: uncCloudSync.claimToken,
      claimUntilColumn: uncCloudSync.claimExpiresAt,
      retryAttemptsColumn: uncCloudSync.attempts,
      retryNotBeforeColumn: uncCloudSync.retryNotBefore,
      retryLastErrorColumn: uncCloudSync.lastError,
      rowLock: "update",
    },
    id: (row) => row.id,
    token: (row) => row.claimToken,
    run: (row, now) => runUncCloudCapabilities(db, row.claimToken ?? "", { ...options, now }),
  });
  return {
    ...job,
    claim: async (...args: Parameters<typeof job.claim>) => {
      if (!uncCloudCapabilitiesJobEnabled()) return [];
      await seedUncCloudSync(db);
      return job.claim(...args);
    },
  };
}

export const githubAppInstallationReconcileColumns = {
  externalAdmission: (
    db: import("@/server/runtime/session-authority").AppDbOrTx,
    row: typeof githubAppInstallationReconciles.$inferSelect,
    options: { now: Date },
  ) => forgeDueAdmission(db, "github_app_installation_reconciles", row.installationId, options.now),
  table: githubAppInstallationReconciles,
  idColumn: githubAppInstallationReconciles.installationId,
  dueColumn: githubAppInstallationReconciles.dueAt,
  retryAttemptsColumn: githubAppInstallationReconciles.retryAttempts,
  retryNotBeforeColumn: githubAppInstallationReconciles.retryNotBefore,
  retryLastErrorColumn: githubAppInstallationReconciles.retryLastError,
  retryFirstFailedAtColumn: githubAppInstallationReconciles.retryFirstFailedAt,
  retryGaveUpAtColumn: githubAppInstallationReconciles.retryGaveUpAt,
  claimTokenColumn: githubAppInstallationReconciles.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: githubAppInstallationReconciles.claimUntil,
};

/**
 * Reconciles pending GitHub App installations from GitHub's current state.
 * The lease outlasts the 90 s sync budget.
 */
export function createGithubAppInstallationReconcileJob(
  db: AppDb,
  deps: { github?: SyncInstallationInput["github"]; deadlineMs?: number } = {},
) {
  const job = rowJob(db, {
    name: "github-app-installation-reconcile",
    columns: githubAppInstallationReconcileColumns,
    id: (r) => r.installationId,
    token: (r) => r.claimToken,
    // Keep the account PK lookup local to the binding, outside the lease planner's join search.
    predicate: sql`${githubAppInstallationReconciles.generation} > ${githubAppInstallationReconciles.reconciledGeneration}
      AND NOT EXISTS (
        SELECT 1 FROM account_integrations i
        WHERE i.provider='github_app'
          AND i.external_id=${githubAppInstallationReconciles.installationId}
          AND (SELECT a.deletion_started_at FROM accounts a WHERE a.id=i.account_id) IS NOT NULL
      )`,
    pollMs: 5000,
    concurrency: 2,
    leaseMs: 180_000,
    run: async (r) =>
      installationLifecycleModule.reconcilePendingInstallation(db, r.installationId, {
        ...deps,
        jobToken: r.claimToken ?? undefined,
      }),
  });
  const complete: typeof job.complete = async ({ row, now }, outcome) => {
    const token = row.claimToken;
    if (!token || !outcome.fenceExternal) return;
    const guard = outcome.fenceExternal;
    try {
      await retryInstallationCompletion(() =>
        db.transaction(async (tx) => {
          const replacement = await guard(tx);
          const deadline = await lockLiveInstallationClaim(tx, row.installationId, token);
          if (!deadline) return;
          await completeDueRow(tx, {
            ...githubAppInstallationReconcileColumns,
            id: row.installationId,
            token,
            now,
            outcome: replacement ?? { ...outcome, fenceExternal: undefined },
          });
          if (!(await liveDeadline(tx, deadline)))
            throw new installationLifecycleModule.LostInstallationClaim();
        }),
      );
    } catch (error) {
      if (!(error instanceof installationLifecycleModule.LostInstallationClaim)) throw error;
    }
  };
  return { ...job, complete };
}

export const projectWebhookReconcileColumns = {
  externalAdmission: (
    db: AppDbOrTx,
    row: typeof projectWebhookReconciles.$inferSelect,
    options: { now: Date },
  ) => forgeDueAdmission(db, "project_webhook_reconciles", row.projectId, options.now),
  table: projectWebhookReconciles,
  idColumn: projectWebhookReconciles.projectId,
  dueColumn: projectWebhookReconciles.dueAt,
  retryAttemptsColumn: projectWebhookReconciles.retryAttempts,
  retryNotBeforeColumn: projectWebhookReconciles.retryNotBefore,
  retryLastErrorColumn: projectWebhookReconciles.retryLastError,
  retryFirstFailedAtColumn: projectWebhookReconciles.retryFirstFailedAt,
  retryGaveUpAtColumn: projectWebhookReconciles.retryGaveUpAt,
  claimTokenColumn: projectWebhookReconciles.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: projectWebhookReconciles.claimUntil,
};

/** Re-registers project hooks whose registrar no longer matches the selected credential. */
export function createProjectWebhookReconcileJob(db: AppDb) {
  return rowJob(db, {
    name: "project-webhook-reconcile",
    columns: projectWebhookReconcileColumns,
    id: (r) => r.projectId,
    token: (r) => r.claimToken,
    predicate: (now) =>
      sql`${scalarHookOwner(sql`${projectWebhookReconciles.projectId}`)} and ${repositoryRuntimeNotHeldSql(repositoryReachAccounts.projectWebhookReconcile, now)}`,
    pollMs: 5000,
    concurrency: 2,
    leaseMs: 120_000,
    run: async (r, now) =>
      projectWebhookReconcileModule.reconcileProjectWebhook(db, r.projectId, now),
  });
}

/** Turns pending gitlab_bot change events into hook reconcile demand. */
export function createGitlabBotChangeConsumerJob(db: AppDb): DueWorkPassJob {
  return {
    planCases: () => [
      {
        key: "gitlab-bot-change-consumer:probe",
        selectiveOn: ["provider"],
        build: (db) => pendingIntegrationChangeQuery(db, "gitlab_bot").getSQL(),
      },
      {
        key: "gitlab-bot-change-consumer:claim",
        selectiveOn: ["provider"],
        build: () => projectWebhookReconcileModule.claimGitlabBotChangesSql(4),
      },
    ],
    name: "gitlab-bot-change-consumer",
    pollMs: 2000,
    concurrency: 1,
    // Consume only when a change is pending, so an idle poll opens no transaction.
    claim: async (connection) => {
      const [pending] = await pendingIntegrationChangeQuery(connection, "gitlab_bot");
      if (!pending) return { worked: false };
      // The claim transaction consumes and arms in one write.
      const consumed = await projectWebhookReconcileModule.consumeGitlabBotChanges(db);
      return { worked: consumed > 0 };
    },
  };
}

export function createMemoryGraphRefreshJob(db: AppDb, deps: MemoryGraphRefreshDependencies = {}) {
  const columns = {
    table: memoryGraphWork,
    idColumn: memoryGraphWork.projectId,
    dueColumn: memoryGraphWork.availableAt,
    retryAttemptsColumn: memoryGraphWork.retryAttempts,
    retryNotBeforeColumn: memoryGraphWork.retryNotBefore,
    retryLastErrorColumn: memoryGraphWork.retryLastError,
    retryFirstFailedAtColumn: memoryGraphWork.retryFirstFailedAt,
    retryGaveUpAtColumn: memoryGraphWork.retryGaveUpAt,
    claimTokenColumn: memoryGraphWork.claimToken,
    rowLock: "update" as const,
    claimUntilColumn: memoryGraphWork.claimUntil,
  };
  const claim = defineDueClaim({ ...columns, name: "memory-graph-refresh" });
  const job = rowJob(db, {
    name: "memory-graph-refresh",
    concurrency: memoryWorkBudget.concurrency,
    columns,
    id: (r) => r.projectId,
    token: (r) => r.claimToken,
    leaseMs: 300000,
    clock: deps.now,
    run: async (r, now) => graphRefreshModule.runMemoryGraphRefresh(db, r, now, deps),
  });
  return {
    ...job,
    planCases: () => [
      ...claim.planCases({ limit: memoryWorkBudget.concurrency, leaseMs: 300_000 }),
      {
        key: "memory-graph-refresh:recover",
        selectiveOn: ["project_id"],
        orderedWorklistIndex: "memory_graph_dirty_pkey",
        build: recoverMemoryGraphWorkSql,
      },
    ],
    claim: async (...args: Parameters<typeof job.claim>) => {
      const [connection, options] = args;
      await recoverMemoryGraphWork(connection, options.now);
      if (await claim.idleMiss(connection, options.now)) return [];

      return connection.transaction(async (tx) => {
        const rows = await claimDueRows(tx, claim, {
          limit: options.limit,
          now: options.now,
          leaseMs: 300000,
        });
        const items = [];
        for (const row of rows) {
          items.push({
            row,
            now: options.now,
            dirty: await readChunkGraphClaim(tx, row.projectId),
          });
        }
        return items;
      });
    },
    run: async (
      item: Awaited<ReturnType<typeof job.claim>>[number] & {
        dirty: import("@/server/engine/memory/embedding/graph-refresh").ChunkGraphClaim;
      },
    ) =>
      dueWorkOutcome(
        await graphRefreshModule.runMemoryGraphRefresh(db, item.row, deps.now?.() ?? item.now, {
          ...deps,
          dirty: item.dirty,
        }),
      ),
  };
}

/** Production safety predicate, also used by PostgreSQL query-plan checks. */
export function checkRuntimeSafetySql(runtimeId: string | SQL, now?: Date | SQL): SQL {
  return sql`SELECT 1 FROM ${runtimes} WHERE ${runtimes.id} = ${runtimeId} AND (${runtimeDueWorkArmsSql(
    runtimeId,
    now,
    true,
  )}) LIMIT 1`;
}

export function runtimeDueWorkArmsSql(
  runtimeId: string | SQL,
  now: Date | SQL | undefined,
  recipientKnown = false,
): SQL {
  const clock = now !== undefined ? timestamptzArg(now) : sql`now()`;
  const taskOpen = sql`(SELECT ${taskStates.phase} <> 'closed' FROM ${taskStates}
    WHERE ${taskStates.taskId} = ${agents.taskId}) IS TRUE`;
  const agentArmed = (candidate: SQL) => sql`coalesce((SELECT true FROM ${agents}
    WHERE ${agents.runtimeId} = ${runtimeId} AND (${candidate})
    LIMIT 1), false)`;
  const routedTaskAllowed = runtimeTaskEligibilitySql({
    runtime: recipientKnown ? "runtimes" : "routed_runtime",
    project: "routed_project",
    task: "routed_task",
  });
  const arms = [
    sql`EXISTS (SELECT 1 FROM agents a WHERE a.runtime_id = ${runtimeId}
      AND a.state IN ('idle','working','dreaming')
      AND (a.pid IS NOT NULL OR (a.intentional_stop_at IS NULL
        AND a.validator_recycle_token IS NULL AND a.validator_recycle_stop_confirmed_at IS NULL)))
`,
    sql`coalesce((
      SELECT true FROM agents a
      WHERE a.runtime_id = ${runtimeId}
        AND a.state IN ('errored','unknown')
        AND a.retry_not_before IS NOT NULL AND a.retry_not_before <= ${clock}
        AND a.error_type IS DISTINCT FROM 'execution_repo_invalidated'
        AND a.error_type IS DISTINCT FROM 'nudge_loop'
        AND (a.stop_reason IS DISTINCT FROM 'retired' OR a.intentional_stop_at IS NULL)
        AND (a.validator_recycle_token IS NULL OR a.validator_recycle_stop_confirmed_at IS NOT NULL)
        AND (SELECT s.phase IN ('plan','execute','assess') AND ${taskRowRepositoryLaunchAllowedSql(sql`t`)}
          AND ${isRetryEnabledSql("a", quotaAutoResumeForProjectSql(sql`t.project_id`))}
          FROM task_states s JOIN tasks t ON t.id = s.task_id WHERE s.task_id = a.task_id) IS TRUE
      ORDER BY a.retry_not_before LIMIT 1
    ), false)
`,
    agentArmed(strandedRepairCandidateSql(now, taskOpen)),
    agentArmed(strandedRecycleCandidateSql(now, taskOpen)),
    sql`coalesce((
      SELECT true FROM tasks routed_task
      WHERE routed_task.auto_start_requested_at IS NOT NULL
        AND routed_task.runtime_id = ${runtimeId}
        AND ${taskRowRepositoryLaunchAllowedSql(sql`routed_task`)}
        AND (SELECT routed_state.phase = 'setup' FROM task_states routed_state
          WHERE routed_state.task_id = routed_task.id) IS TRUE
        AND (SELECT ${
          recipientKnown
            ? routedTaskAllowed
            : sql`(SELECT ${routedTaskAllowed} FROM runtimes routed_runtime WHERE routed_runtime.id = ${runtimeId})`
        }
          FROM projects routed_project WHERE routed_project.id = routed_task.project_id) IS TRUE
      LIMIT 1
    ), false)
`,
    sql`EXISTS (
      SELECT 1 FROM agents a
      CROSS JOIN LATERAL (SELECT p0.* FROM pending_agent_inputs p0
        WHERE p0.target_agent_id = a.id OFFSET 0) p
      WHERE a.runtime_id = ${runtimeId}
        AND (SELECT s.phase <> 'closed' FROM task_states s WHERE s.task_id = a.task_id) IS TRUE
        AND (p.dispatch_claimed_at IS NULL
          OR (a.stop_reason = 'idle_ttl' AND a.intentional_stop_at IS NOT NULL)
          OR (a.state IN ('unknown', 'errored') AND a.pid IS NULL
            AND a.runtime_spawn_accepted_connection_seq IS NULL))
        AND a.error_type IS DISTINCT FROM 'execution_repo_invalidated' AND a.error_type IS DISTINCT FROM 'nudge_loop'
        AND (a.stop_reason IS DISTINCT FROM 'retired' OR a.intentional_stop_at IS NULL)
        AND (a.shutdown_requested_at IS NULL OR a.dreaming_requested_at IS NOT NULL)
        AND (a.intentional_stop_at IS NULL OR a.stop_reason IN ('dormancy_park','idle_ttl'))
        AND (a.retry_not_before IS NULL OR a.retry_not_before <= ${clock})
        AND ${isRetryEnabledSql(
          "a",
          quotaAutoResumeForProjectSql(
            sql`(SELECT input_task.project_id FROM tasks input_task WHERE input_task.id = a.task_id)`,
          ),
        )}
        AND (a.validator_recycle_token IS NULL OR a.validator_recycle_stop_confirmed_at IS NOT NULL)
        AND CASE WHEN a.dreaming_requested_at IS NOT NULL OR a.state = 'dreaming'
          THEN a.dreaming_requested_at IS NOT NULL AND a.pid IS NOT NULL AND p.kind = 'memory_review'
          ELSE true END
    )
`,
    sql`(${pendingInputCancellationDeadlineSql(runtimeId)}) IS NOT NULL`,
    runtimeEffectDueSql({ runtimeId, now }, undefined, recipientKnown),
  ];
  // CASE is deliberately ordered: cheap positive arms avoid costly routing
  // rechecks and the planner cannot reorder them as boolean OR operands.
  return sql`CASE ${sql.join(
    arms.map((arm) => sql`WHEN ${arm} THEN true`),
    sql` `,
  )} ELSE false END`;
}

/** Service discovery also bootstraps runtimes whose first worktree sweep has no deadline. */
export function checkRuntimeServiceSafetySql(
  runtimeId: string | SQL,
  now?: Date | SQL,
  worktreeSweepEnabled = process.env.WORKTREE_SWEEP_DISABLED !== "true",
): SQL {
  const clock = now !== undefined ? timestamptzArg(now) : sql`now()`;
  return sql`SELECT 1 FROM ${runtimes} WHERE ${runtimes.id} = ${runtimeId} AND CASE
    WHEN ${worktreeSweepEnabled ? sql`(${runtimes.worktreeSweepDueAt} IS NULL OR ${runtimes.worktreeSweepDueAt} <= ${clock})` : sql`false`} THEN true
    ELSE ${runtimeEffectDueSql({ runtimeId, now }, SERVICE_EFFECT_KINDS, true)}
  END LIMIT 1`;
}

const safetyPlanRuntimeId = "due-work-plan-runtime";
const safetyPlanNow = new Date("2030-01-01T00:00:00Z");
const safetyPlanColumns = [
  "agents.runtime_id",
  "agents.retry_not_before",
  "tasks.runtime_id",
  "pending_agent_inputs.target_agent_id",
  "pending_input_cancellations.runtime_id",
  "task_effects.runtime_id",
  "task_effects.task_id",
  "task_effects.agent_id",
  "task_effects.available_at",
  "task_effects.payload",
];
registerRuntimePlanCase(
  "runtime-pass:safety",
  () => checkRuntimeSafetySql(safetyPlanRuntimeId, safetyPlanNow),
  safetyPlanColumns,
);
registerRuntimePlanCase(
  "runtime-pass:safety:db-clock",
  () => checkRuntimeSafetySql(safetyPlanRuntimeId),
  safetyPlanColumns,
);
registerRuntimePlanCase(
  "runtime-pass:service-safety",
  () => checkRuntimeServiceSafetySql(safetyPlanRuntimeId, safetyPlanNow, true),
  safetyPlanColumns,
);
registerRuntimePlanCase(
  "runtime-pass:service-safety:no-sweep",
  () => checkRuntimeServiceSafetySql(safetyPlanRuntimeId, safetyPlanNow, false),
  safetyPlanColumns,
);

/** `"db"` reads PostgreSQL `now()`; `"bound"` binds the caller's clock. */
type RuntimeSafetyClock = "db" | "bound";
interface RuntimeSafetySlots extends Record<string, string | Date> {
  runtimeId: string;
  now: Date;
}

const runtimeSafetyStatement = compiledSql(
  "checkRuntimeSafety",
  (clock: RuntimeSafetyClock, args: SqlArgs<RuntimeSafetySlots>) =>
    checkRuntimeSafetySql(
      args.runtimeId,
      clock === "bound" ? compiledClockArg(args.now) : undefined,
    ),
  (clock) => `${clock}:${String(taskRepositoryExecutionEnabled())}`,
);

const runtimeServiceSafetyStatement = compiledSql(
  "checkRuntimeServiceSafety",
  (
    variant: { clock: RuntimeSafetyClock; worktreeSweepEnabled: boolean },
    args: SqlArgs<RuntimeSafetySlots>,
  ) =>
    checkRuntimeServiceSafetySql(
      args.runtimeId,
      variant.clock === "bound" ? compiledClockArg(args.now) : undefined,
      variant.worktreeSweepEnabled,
    ),
  (variant) => `${variant.clock}:${String(variant.worktreeSweepEnabled)}`,
);

export async function checkRuntimeSafety(db: AppDb, runtimeId: string, now?: Date): Promise<Date> {
  const clock: RuntimeSafetyClock = now === undefined ? "db" : "bound";
  const values = now === undefined ? { runtimeId } : { runtimeId, now };
  const worktreeSweepEnabled = process.env.WORKTREE_SWEEP_DISABLED !== "true";
  await db.transaction(async (tx) => {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    const result = await tx.execute(runtimeSafetyStatement(tx, clock, values));
    if (result.rows.length) await requestDispatch(tx, runtimeId, { now });
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
    const service = await tx.execute(
      runtimeServiceSafetyStatement(tx, { clock, worktreeSweepEnabled }, values),
    );
    if (service.rows.length) await requestDispatch(tx, runtimeId, { lane: "service", now });
  });
  return new Date((await dueWorkTime(db, now)).getTime() + 60_000);
}

let installedJobsDisposer: (() => void) | undefined;

/** Custom jobs pending explicit claim/sweep plan cases. */
export const PENDING_PLAN_CASES = new Set<string>();

export interface SchedulerDueWorkRegistrationOptions {
  includeRetention?: boolean;
  includeBackgroundRefresh?: boolean;
  /** Enumerate gated jobs for plan checks without starting any runners. */
  includePlanCatalog?: boolean;
}

export function backgroundRefreshDueWorkEnabled(
  options: SchedulerDueWorkRegistrationOptions = {},
  disableEnvVar?: string,
): boolean {
  if (options.includePlanCatalog) return true;
  if (disableEnvVar && process.env[disableEnvVar] === "true") return false;
  return (
    options.includeBackgroundRefresh === true ||
    (process.env.NODE_ENV !== "test" && !e2eFixturesEnabled())
  );
}

export function retentionDueWorkEnabled(
  options: SchedulerDueWorkRegistrationOptions = {},
): boolean {
  return (
    options.includePlanCatalog === true ||
    options.includeRetention === true ||
    (process.env.TASK_RETENTION_SWEEP_DISABLED !== "true" &&
      process.env.NODE_ENV !== "test" &&
      !e2eFixturesEnabled())
  );
}

const RETENTION_PROOF_REAP_BATCH = 500;

/** Register independent jobs before starting the runner. The return value removes this installation. */
export function registerSchedulerDueWorkJobs(
  db: AppDb,
  options: SchedulerDueWorkRegistrationOptions = {},
): () => void {
  ensureExternalEffectsRegistered();
  installedJobsDisposer?.();
  const modules = {
    taskDataRetention: taskDataRetentionModule,
    conversationRetention: conversationRetentionModule,
    followups: followupRepairModule,
    goalBridge: goalBridgeModule,
    validation: validationCancellationRepairModule,
    conditions: taskConditionReconciliationModule,
    retention: pollGuardrailsModule,
    push: pushSenderModule,
    invalidation: inputInvalidationIntentsModule,
    gitPush: gitPushRequestsModule,
    stranded: strandedAgentsModule,
    effects: dispatcherModule,
    effectClaims: claimModule,
    recovery: recoveryModule,
    spawnRepair: spawnRepairModule,
    lostRuntimeCommands: lostRuntimeCommandsModule,
    leaseExpiry: connectionLeaseExpiryModule,
    inputOutbox: pendingInputOutboxModule,
    recycleWedgedCleanups: recycleWedgedCleanupRepairModule,
    releasedPublications: resultPublicationRequestModule,
  };
  let routedStartCursor: RoutedStartCursor = { afterTaskId: null };
  const retentionJobs = retentionDueWorkEnabled(options)
    ? [
        registerDueWorkJob(createIntegrationRetentionJob(db)),
        registerDueWorkJob(createIntegrationOutboxRetentionJob(db)),
        registerDueWorkJob(
          rowJob(db, {
            name: "task-data-retention",
            columns: taskDataRetentionColumns,
            id: (r) => r.id,
            token: (r) => r.taskDataRetentionClaimToken,
            concurrency: 2,
            pollMs: 5000,
            leaseMs: 600000,
            run: async (r, now) => modules.taskDataRetention.runTaskDataRetention(db, r, now),
          }),
        ),
        registerDueWorkJob(
          rowJob(db, {
            name: "conversation-retention",
            columns: conversationRetentionColumns,
            id: (r) => r.id,
            token: (r) => r.conversationRetentionClaimToken,
            concurrency: 2,
            pollMs: 5000,
            leaseMs: 600000,
            run: async (r, now) =>
              modules.conversationRetention.runConversationRetention(db, r, now),
          }),
        ),
        registerDueWorkJob<never>({
          planCases: () => [
            {
              key: "released-document-cleanup:retired-guards",
              orderedWorklistIndex: "task_retention_retired_guards_pkey",
              build: () => retiredTaskRetentionGuardsSql(RETENTION_PROOF_REAP_BATCH),
            },
            {
              key: "released-document-cleanup:expired-cleanup-witnesses",
              selectiveOn: ["expires_at"],
              build: () => expiredTaskRetentionCleanupWitnessesSql(RETENTION_PROOF_REAP_BATCH),
            },
            {
              key: "released-document-cleanup:expired-blocked-witnesses",
              selectiveOn: ["expires_at"],
              build: () => expiredBlockedTaskRetentionWitnessesSql(),
            },
            {
              key: "released-document-cleanup:claim",
              selectiveOn: ["retention_state"],
              build: (db) => releasedDocumentCandidatesQuery(db).getSQL(),
            },
            {
              key: "released-document-cleanup:orphan-claim",
              selectiveOn: ["retention_state"],
              build: (db) => orphanedTaskDocumentCandidatesQuery(db).getSQL(),
            },
          ],
          name: "released-document-cleanup",
          pollMs: 60_000,
          concurrency: 1,
          claim: async (connection) => {
            await connection.transaction(async (tx) => {
              await reapTaskRetentionProofRows(tx, { limit: RETENTION_PROOF_REAP_BATCH });
            });
            await sweepExpiredTaskRetentionWitnesses(connection);
            await sweepReleasedDocuments(connection);
            return [];
          },
          run: () => Promise.resolve({ next: null }),
          complete: async () => {
            /* Each deletion commits in the bounded DB-only sweep. */
          },
        }),
      ]
    : [];
  const backgroundRefreshJobs = backgroundRefreshDueWorkEnabled(options)
    ? [registerDueWorkJob(createProviderMergeBindingRepairJob(db))]
    : [];
  const unregister = [
    ...(tasklessExpiryEnabled(options)
      ? [registerDueWorkJob(createTasklessExpiryJob(db, options))]
      : []),
    registerDueWorkJob(createForgeCiHeadJob(db)),
    registerDueWorkJob(createMcpConfigDeliveryJob(db)),
    registerDueWorkJob(createMcpOAuthRefreshRetryJob(db)),
    registerDueWorkJob(createAccountKeyResealJob(db)),
    registerDueWorkJob(
      rowJob(db, {
        name: "project-quota-policy-publication",
        columns: quotaPolicyWorkColumns,
        id: (row) => row.projectId,
        token: (row) => row.claimToken,
        run: async (row) => {
          await publishProjectQuotaPolicyPage(db, row);
          return null;
        },
      }),
    ),
    registerDueWorkJob(createPatHostRetirementJob(db)),
    registerSlackDueWorkJobs(db, { ungated: options.includePlanCatalog }),
    registerDueWorkPassJob(createScheduleTickJob(db)),
    registerIntegrationRoutingJobs(db),
    registerDueWorkPassJob(createIntegrationLoopSeedJob(db)),
    registerIntegrationOutboxJobs(db),
    registerDueWorkJob(createIntegrationDeliveryFailuresJob(db)),
    registerIntegrationMailboxJob(db),
    registerDueWorkJob(createStorageMaintenanceJob(db)),
    ...(options.includePlanCatalog || telemetryEnvState(currentTelemetryEnv()).enabled
      ? [registerDueWorkJob(createTelemetryHeartbeatJob(db))]
      : []),
    ...(options.includePlanCatalog || uncCloudCapabilitiesJobEnabled()
      ? [registerDueWorkJob(createUncCloudCapabilitiesJob(db))]
      : []),
    ...retentionJobs,
    ...(backgroundRefreshDueWorkEnabled(options, "MEMORY_GRAPH_SWEEPER_DISABLED")
      ? [registerDueWorkJob(createMemoryGraphRefreshJob(db))]
      : []),
    ...backgroundRefreshJobs,
    registerDueWorkJob(createCiDemandTransferJob(db)),
    registerDueWorkJob(createMergeabilityRecheckJob(db)),
    registerDueWorkJob(
      rowJob(db, {
        name: "followup-recovery",
        columns: followupRepairColumns,
        id: (r) => r.id,
        token: (r) => r.followupRepairClaimToken,
        predicate: isNull(events.followupInputEnqueuedAt),
        run: async (r) => {
          const result = await modules.followups.recoverSuccessfulFollowupInput(db, r.id);
          return result === "retryable_pending_disposition" ? { retryable: "no_progress" } : null;
        },
      }),
    ),
    registerDueWorkJob(
      rowJob(db, {
        name: "goalie-owner-intents",
        columns: ownerMaterializeColumns,
        id: (r) => r.id,
        token: (r) => r.materializeClaimToken,
        predicate: isNull(ownerNotificationIntents.consumedAt),
        run: async (r, now) => {
          await modules.goalBridge.flushGoalieOwnerNotificationIntents(db, {
            intentId: r.id,
            claimToken: r.materializeClaimToken ?? undefined,
            now,
          });
          const [current] = await db
            .select({ consumedAt: ownerNotificationIntents.consumedAt })
            .from(ownerNotificationIntents)
            .where(eq(ownerNotificationIntents.id, r.id));
          return current && !current.consumedAt ? { retryable: "no_progress" } : null;
        },
      }),
    ),
    registerDueWorkJob(
      rowJob(db, {
        name: "obsolete-validation-round-repair",
        columns: validationRepairColumns,
        id: (r) => r.id,
        token: (r) => r.repairClaimToken,
        run: async (r) => {
          await modules.validation.sweepObsoleteValidationRounds(db, {
            roundId: r.id,
            claimToken: r.repairClaimToken ?? undefined,
          });
        },
      }),
    ),
    registerDueWorkJob(createHandoffReturnJob(db)),
    registerDueWorkJob(createReviewReadyNotificationJob(db)),
    registerDueWorkJob(createTaskNotificationConditionsJob(db)),
    registerDueWorkJob(
      rowJob(db, {
        name: "notification-subject-conditions",
        columns: notificationConditionColumns,
        id: (r) => r.id,
        token: (r) => r.conditionCheckClaimToken,
        predicate: sql`${userNotifications.state} = 'pending'`,
        run: async (r) => {
          await modules.conditions.repairTaskNotificationCandidate(db, {
            taskId: r.taskId,
            cursor: r.id,
            notificationId: r.id,
          });
        },
      }),
    ),
    registerDueWorkJob(
      rowJob(db, {
        name: "poll-guardrail-history-retention",
        columns: pollRetentionColumns,
        claim: { limitOrderedRanges: true },
        id: (r) => r.id,
        token: (r) => r.retentionClaimToken,
        pollMs: 60_000,
        predicate: sql`${pollGuardrailEpisodes.endedAt} IS NOT NULL AND coalesce(${pollGuardrailEpisodes.actions} #>> '{interrupt,status}', '') NOT IN ('pending','claimed','dispatching')`,
        run: async (r, now) => {
          await modules.retention.deleteClaimedPollGuardrailEpisode(db, r, now);
        },
      }),
    ),
    registerDueWorkJob(
      rowJob(db, {
        name: "runtime-safety-check",
        columns: runtimeSafetyColumns,
        id: (r) => r.id,
        token: (r) => r.claimToken,
        pollMs: 1000,
        drainBacklog: true,
        run: (r, now) => checkRuntimeSafety(db, r.id, now),
      }),
    ),
    registerDueWorkJob(
      rowJob(db, {
        name: "null-runtime-stranded-repair",
        columns: nullRuntimeRepairColumns,
        id: (r) => r.id,
        token: (r) => r.strandedRepairClaimToken,
        predicate: isNull(agents.runtimeId),
        claim: { probeExtraPredicate: true },
        run: async (r, injectedNow) => {
          const { sweepStrandedAgents } = modules.stranded;
          const result = await sweepStrandedAgents(db, {
            runtimeId: null,
            agentId: r.id,
            now: injectedNow,
            limit: 1,
          });
          const disposition = result.dispositions[0];
          if (disposition?.disposition === "protected") return { retryable: "spawn_owner" };
          if (disposition?.disposition === "failed")
            return { retryable: "retire_failed", error: disposition.error };
          return result.nextDueAt;
        },
      }),
    ),
    registerDueWorkJob({
      planCases: modules.effectClaims.socketFreeEffectPlanCases,
      name: "socket-free-effects",
      pollMs: 1000,
      concurrency: 4,
      claim: async (connection, options) =>
        (await modules.effectClaims.claimEffects(connection, { ...options, lane: "db" })).map(
          (effect) => ({ effect, now: options.now }),
        ),
      run: async ({ effect, now }) => {
        await modules.effects.runSocketFreeEffects(db, { claimedEffects: [effect], now });
        return { next: null };
      },
      complete: async () => {
        /* Effect settlement owns its token fence. */
      },
    }),
    registerDueWorkJob<never>({
      planCases: () => [
        {
          key: "closed-task-pending-input-orphans:claim",
          selectiveOn: ["task_id", "integration_delivery_id", "phase"],
          build: () => modules.inputOutbox.closedTaskPendingInputOrphanCandidatesSql(4),
        },
      ],
      name: "closed-task-pending-input-orphans",
      pollMs: 60_000,
      concurrency: 1,
      claim: async (connection) => {
        await modules.inputOutbox.purgeClosedTaskPendingInputOrphans(connection);
        return [];
      },
      run: () => Promise.resolve({ next: null }),
      complete: async () => {
        /* Each task's orphans commit in their own bounded transaction. */
      },
    }),
    registerDueWorkJob<never>({
      planCases: () => [
        {
          key: "recycle-wedged-cleanup-repair:claim",
          selectiveOn: ["last_error"],
          build: (db) =>
            modules.recycleWedgedCleanups.recycleWedgedCleanupCandidatesQuery(db, 4).getSQL(),
        },
      ],
      name: "recycle-wedged-cleanup-repair",
      pollMs: 60_000,
      concurrency: 1,
      claim: async (connection) => {
        await modules.recycleWedgedCleanups.repairRecycleWedgedCleanups(connection);
        return [];
      },
      run: () => Promise.resolve({ next: null }),
      complete: async () => {
        /* Each cleanup re-arms in its own revalidated transaction. */
      },
    }),
    registerDueWorkJob<never>({
      planCases: () => [
        {
          key: "released-result-publication-repair:first",
          selectiveOn: ["validation_standing"],
          build: (db) =>
            modules.releasedPublications.releasedPublicationCandidatesQuery(db, 4, null).getSQL(),
        },
        {
          key: "released-result-publication-repair:resume",
          selectiveOn: ["validation_standing"],
          build: (db) =>
            modules.releasedPublications
              .releasedPublicationCandidatesQuery(db, 4, "plan-cursor")
              .getSQL(),
        },
      ],
      name: "released-result-publication-repair",
      pollMs: 60_000,
      concurrency: 1,
      claim: async (connection) => {
        await modules.releasedPublications.repairReleasedResultPublications(connection);
        return [];
      },
      run: () => Promise.resolve({ next: null }),
      complete: async () => {
        /* Each attempt's publication request commits in its own locked transaction. */
      },
    }),
    registerDueWorkPassJob({
      planCases: () => [
        {
          key: "effect-lease-recovery:claim",
          selectiveOn: ["lease_expires_at"],
          build: (db) => modules.recovery.expiredEffectCandidatesQuery(db, 4, new Date()).getSQL(),
        },
        {
          key: "effect-lease-recovery:retained-document-applications",
          selectiveOn: ["task_effects.available_at", "task_effects.retry_not_before"],
          build: (db) => retainedDocumentApplicationCandidatesQuery(db, new Date(), 4).getSQL(),
        },
      ],
      name: "effect-lease-recovery",
      pollMs: 1000,
      concurrency: 4,
      // The DB-only claim helper settles recovery.
      claim: async (connection, options) => {
        const recovered = await modules.recovery.recoverExpiredEffectLeases(connection, options);
        return { worked: recovered.inspected > 0 };
      },
    }),
    registerDueWorkJob({
      planCases: () => [
        {
          key: "runtime-connection-lease-expiry:claim",
          selectiveOn: ["connection_lease_at"],
          build: (db) =>
            modules.leaseExpiry
              .expiredRuntimeConnectionsQuery(db, { limit: 4, now: new Date() }, [])
              .getSQL(),
        },
        {
          key: "runtime-connection-lease-expiry:skipped",
          selectiveOn: ["connection_lease_at"],
          build: (db) =>
            modules.leaseExpiry
              .expiredRuntimeConnectionsQuery(db, { limit: 4, now: new Date() }, ["plan-runtime"])
              .getSQL(),
        },
      ],
      name: "runtime-connection-lease-expiry",
      pollMs: 15_000,
      concurrency: 4,
      drainBacklog: true,
      runWatchdogMs: 60_000,
      claim: async (connection, options) =>
        modules.leaseExpiry.claimExpiredRuntimeConnections(connection, options),
      run: async (item, signal) =>
        modules.leaseExpiry.releaseExpiredRuntimeConnection(db, item, signal),
      complete: async () => {
        /* The release commits under the runtime authority gate. */
      },
    }),
    registerDueWorkJob<never>({
      planCases: () => [
        {
          key: "stranded-spawn-failed-reconcile:claim",
          selectiveOn: ["ambiguity_detail"],
          build: (db) => modules.spawnRepair.strandedSpawnFailedCandidatesQuery(db, 4).getSQL(),
        },
        {
          key: "stranded-spawn-failed-reconcile:lost-first",
          selectiveOn: [
            "task_effects.process_absent_at_seq",
            "task_effects.state",
            "task_effects.lease_expires_at",
            "agents.id",
          ],
          build: (db) =>
            modules.lostRuntimeCommands
              .lostRuntimeCommandCandidatesQuery(db, { limit: 4 }, null)
              .getSQL(),
        },
        {
          key: "stranded-spawn-failed-reconcile:lost-resume",
          selectiveOn: [
            "task_effects.process_absent_at_seq",
            "task_effects.state",
            "task_effects.lease_expires_at",
            "agents.id",
          ],
          build: (db) =>
            modules.lostRuntimeCommands
              .lostRuntimeCommandCandidatesQuery(db, { limit: 4 }, "plan-cursor")
              .getSQL(),
        },
        {
          key: "stranded-spawn-failed-reconcile:lost-runtime",
          selectiveOn: [
            "task_effects.runtime_id",
            "task_effects.process_absent_at_seq",
            "task_effects.state",
            "task_effects.lease_expires_at",
            "agents.id",
          ],
          build: (db) =>
            modules.lostRuntimeCommands
              .lostRuntimeCommandCandidatesQuery(db, { limit: 4, runtimeId: "plan-runtime" }, null)
              .getSQL(),
        },
        {
          key: "stranded-spawn-failed-reconcile:lost-effect",
          selectiveOn: ["task_effects.id"],
          build: (db) =>
            modules.lostRuntimeCommands
              .lostRuntimeCommandCandidatesQuery(db, { limit: 4, effectId: "plan-effect" }, null)
              .getSQL(),
        },
      ],
      name: "stranded-spawn-failed-reconcile",
      pollMs: 60_000,
      concurrency: 1,
      claim: async (connection, options) => {
        await modules.spawnRepair.reconcileStrandedSpawnFailedEffects(connection, {
          limit: options.limit,
        });
        // Durable backstop for commands whose loss proof landed while the
        // snapshot postcommit or the dispatcher hook did not finish.
        await modules.lostRuntimeCommands.settleLostRuntimeCommandsBackstop(connection);
        return [];
      },
      run: () => Promise.resolve({ next: null }),
      complete: async () => {
        /* The DB-only claim helper settles stranded effects. */
      },
    }),
    registerDueWorkJob<never>({
      planCases: () => [
        {
          key: "routed-task-auto-start:first",
          selectiveOn: ["auto_start_requested_at"],
          build: (db) =>
            routedStartCandidatesQuery(db, { afterTaskId: null }, 4, new Date()).getSQL(),
        },
        {
          key: "routed-task-auto-start:resume",
          selectiveOn: ["auto_start_requested_at"],
          build: (db) =>
            routedStartCandidatesQuery(
              db,
              { afterTaskId: "plan-cursor", requestedAt: "2026-01-01T00:00:00Z" },
              4,
              new Date(),
            ).getSQL(),
        },
      ],
      name: "routed-task-auto-start",
      pollMs: 15_000,
      concurrency: 1,
      claim: async (connection) => {
        const batch = await startRoutedTaskBatch(connection, routedStartCursor, 100);
        routedStartCursor = batch.cursor;
        return [];
      },
      run: () => Promise.resolve({ next: null }),
      complete: async () => {
        /* The bounded claim pass owns each canonical start. */
      },
    }),
    registerDueWorkJob({
      planCases: () => [
        {
          key: "web-push:claim",
          selectiveOn: ["push_due_at", "push_retry_not_before", "push_claimed_until"],
          build: (db) => modules.push.notificationPushCandidatesQuery(db, new Date(), 4).getSQL(),
        },
        {
          key: "web-push:candidate",
          selectiveOn: ["push_due_at", "push_retry_not_before", "push_claimed_until"],
          build: (db) =>
            modules.push.notificationPushCandidatesQuery(db, new Date(), 1, false).getSQL(),
        },
      ],
      name: "web-push",
      pollMs: 1000,
      concurrency: 10,
      claim: async (connection, options) =>
        modules.push.claimDueNotificationPushes(connection, options),
      run: async (claim) => {
        await modules.push.sendClaimedNotificationPush(db, claim, { now: claim.now });
        return { next: null };
      },
      complete: async () => {
        /* Sender settles its token-fenced lease. */
      },
    }),
    registerDueWorkJob(createEmailOutboxJob(db)),
    registerDueWorkJob(createExternalFailureUnblockSweepJob(db)),
    registerDueWorkJob(createTaskQuiescenceJob(db)),
    registerDueWorkJob(createForkSpawnReissueJob(db)),
    registerDueWorkJob(createForkSlotAdmissionJob(db)),
    registerDueWorkJob(createWebhookDeliveryRecoveryJob(db)),
    registerDueWorkJob(createPrReconcileJob(db)),
    registerDueWorkJob(createForgeTagConfirmationJob(db)),
    registerDueWorkJob(createGithubAppInstallationReconcileJob(db)),
    registerDueWorkJob(createGithubAppCutoverConsumerJob(db)),
    registerDueWorkJob(createProjectHookReconcileJob(db)),
    registerDueWorkJob(createProjectHookCleanupJob(db)),
    ...(repositoryCutoverFixture()
      ? []
      : [registerDueWorkJob(createHardDeletionCompletionJob(db))]),
    registerDueWorkPassJob(createGitlabBotChangeConsumerJob(db)),
    registerDueWorkJob(createProjectWebhookReconcileJob(db)),
    registerDueWorkJob({
      planCases: () => [
        {
          key: "result-input-invalidation:claim",
          selectiveOn: ["available_at", "id"],
          build: (db) =>
            modules.invalidation
              .invalidationIntentCandidatesQuery(db, 4, undefined, new Date())
              .getSQL(),
        },
        {
          key: "result-input-invalidation:candidate",
          selectiveOn: ["available_at", "id"],
          build: (db) =>
            modules.invalidation
              .invalidationIntentCandidatesQuery(db, 1, undefined, new Date(), false)
              .getSQL(),
        },
        {
          key: "result-input-invalidation:targeted",
          selectiveOn: ["available_at", "id"],
          build: (db) =>
            modules.invalidation
              .invalidationIntentCandidatesQuery(db, 4, ["plan-intent"], new Date())
              .getSQL(),
        },
      ],
      name: "result-input-invalidation",
      pollMs: 1000,
      concurrency: 4,
      claim: async (connection, options) =>
        modules.invalidation.claimResultInputInvalidationIntents(connection, options),
      run: async (row) => {
        await modules.invalidation.runClaimedResultInputInvalidationIntent(db, row);
        return { next: null };
      },
      complete: async () => {
        /* Intent settlement owns its token. */
      },
    }),
    registerDueWorkJob({
      planCases: () => [
        {
          key: "git-push-deadline:claim",
          selectiveOn: ["deadline_at", "state"],
          build: (db) =>
            modules.gitPush
              .gitPushDeadlineCandidatesQuery(db, { limit: 4, now: new Date() })
              .getSQL(),
        },
        {
          key: "git-push-deadline:candidate",
          selectiveOn: ["deadline_at", "state"],
          build: (db) =>
            modules.gitPush
              .gitPushDeadlineCandidatesQuery(db, { limit: 1, now: new Date() }, false)
              .getSQL(),
        },
      ],
      name: "git-push-deadline",
      pollMs: 1000,
      concurrency: 4,
      claim: async (connection, options) =>
        modules.gitPush.claimGitPushDeadlines(connection, options),
      run: async (row) => {
        await modules.gitPush.runClaimedGitPushDeadline(db, row);
        return { next: null };
      },
      complete: async () => {
        /* Push settlement checks its deadline token. */
      },
    }),
  ];
  const dispose = () => {
    for (const stop of unregister) stop();
    if (installedJobsDisposer === dispose) installedJobsDisposer = undefined;
  };
  installedJobsDisposer = dispose;
  return dispose;
}
