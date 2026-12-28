import { expirePrompt } from "@/server/integrations/forge/prompt-expiry";
import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  canvasSyncRequests,
  documentBindingWork,
  documentSyncDrains,
  emailOutbox,
  externalFailureBlockedWork,
  forgeCiHeadStates,
  forgeIdentityPrompts,
  forgeSelfOperations,
  githubAppInstallationReconciles,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationChangeEvents,
  integrationChannelRebinds,
  integrationLoopSeedDemands,
  integrationOutbox,
  integrationStatusRefreshes,
  integrationUserNotices,
  pendingInputCancellations,
  projectHookReconciles,
  projectWebhookReconciles,
  prReconciles,
  replicaPublicationRecoveries,
  resultInputInvalidationIntents,
  runtimeSignalReceipts,
  runtimeSignalRejections,
  slackCanvasPublicationDocuments,
  userNotifications,
  webhookDeliveries,
} from "@/server/db/schema";
import { legacyWebhookDeliverySql } from "@/server/git/webhook-deliveries";
import {
  blockedExternalWorkExpiryPlanCases,
  expireBlockedExternalWork,
} from "@/server/external-failure/taskless-expiry";
import {
  actionStepHasLiveLeaseSql,
  expireIntegrationActionReceipt,
} from "@/server/integrations/action-receipt-expiry";
import { expireForgeCiHead } from "@/server/integrations/forge/ci-expiry";
import { expireOutboxOps, outboxHasLiveLeaseSql } from "@/server/integrations/outbound/expiry";
import { expireLoopSeedDemand } from "@/server/integrations/routing/loop-seeds";
import { expireRuntimeSignalReceipt } from "@/server/runtime/signal-receipt-retention";
import type { TasklessExpiryEntry } from "./taskless-expiry";

const all = sql`TRUE`;
const outboxChild = alias(integrationOutbox, "expiry_outbox_child");

export const REMAINING_TASKLESS_EXPIRY_ENTRIES: readonly TasklessExpiryEntry[] = [
  {
    table: integrationOutbox,
    keyColumns: [integrationOutbox.id],
    createdColumn: integrationOutbox.createdAt,
    ownerFree: sql`${integrationOutbox.taskId} IS NULL`,
    leaseColumns: [
      integrationOutbox.claimExpiresAt,
      integrationOutbox.reconcileClaimExpiresAt,
      integrationOutbox.providerDispatchLeaseUntil,
    ],
    discoveryPredicate: (now) => sql`NOT EXISTS (
      SELECT 1 FROM ${integrationOutbox} AS ${outboxChild}
      WHERE ${outboxChild.dependsOnOpId} = ${integrationOutbox.id}
        AND ${outboxHasLiveLeaseSql(now, outboxChild)}
    )`,
    handler: async (tx, candidate, guards) =>
      (await guards.lock()) && (await expireOutboxOps(tx, candidate.keys, guards.now))
        ? guards.delete()
        : false,
  },
  {
    table: userNotifications,
    keyColumns: [userNotifications.id],
    createdColumn: userNotifications.createdAt,
    ownerFree: sql`${userNotifications.taskId} IS NULL`,
    leaseColumns: [userNotifications.pushClaimedUntil, userNotifications.conditionCheckClaimUntil],
  },
  {
    table: emailOutbox,
    keyColumns: [emailOutbox.id],
    createdColumn: emailOutbox.createdAt,
    ownerFree: all,
    leaseColumns: [emailOutbox.claimUntil],
  },
  {
    table: webhookDeliveries,
    keyColumns: [webhookDeliveries.id],
    createdColumn: webhookDeliveries.createdAt,
    ownerFree: legacyWebhookDeliverySql(),
    leaseColumns: [webhookDeliveries.leaseUntil, webhookDeliveries.recoveryClaimUntil],
  },
  {
    table: integrationChangeEvents,
    keyColumns: [integrationChangeEvents.id],
    createdColumn: integrationChangeEvents.createdAt,
    ownerFree: all,
  },
  {
    table: forgeCiHeadStates,
    keyColumns: [forgeCiHeadStates.id],
    createdColumn: forgeCiHeadStates.createdAt,
    ownerFree: all,
    leaseColumns: [forgeCiHeadStates.claimUntil],
    agedByHandler: true,
    handler: (tx, row, guards) => expireForgeCiHead(tx, row, guards, true),
  },
  {
    table: prReconciles,
    keyColumns: [prReconciles.id],
    createdColumn: prReconciles.createdAt,
    ownerFree: sql`${prReconciles.taskId} IS NULL`,
    pageSize: 128,
    leaseColumns: [prReconciles.claimUntil],
  },
  {
    table: projectHookReconciles,
    keyColumns: [projectHookReconciles.projectId],
    createdColumn: projectHookReconciles.createdAt,
    // Drive the age range rather than the partial unbound project key.
    ownerFree: sql`(${projectHookReconciles.remoteId} IS NULL) IS TRUE`,
    leaseColumns: [projectHookReconciles.claimUntil],
  },
  {
    table: projectHookReconciles,
    planQualifier: "remote",
    keyColumns: [projectHookReconciles.projectId, projectHookReconciles.remoteId],
    createdColumn: projectHookReconciles.createdAt,
    ownerFree: sql`${projectHookReconciles.remoteId} IS NOT NULL`,
    discoveryPredicate: () => sql`${projectHookReconciles.dueAt} IS NULL
      AND ${projectHookReconciles.claimToken} IS NULL AND ${projectHookReconciles.retryGaveUpAt} IS NULL`,
  },
  {
    table: projectWebhookReconciles,
    keyColumns: [projectWebhookReconciles.projectId],
    createdColumn: projectWebhookReconciles.createdAt,
    ownerFree: all,
    leaseColumns: [projectWebhookReconciles.claimUntil],
  },
  {
    table: githubAppInstallationReconciles,
    keyColumns: [githubAppInstallationReconciles.installationId],
    createdColumn: githubAppInstallationReconciles.createdAt,
    ownerFree: all,
    leaseColumns: [githubAppInstallationReconciles.claimUntil],
  },
  {
    table: integrationStatusRefreshes,
    keyColumns: [integrationStatusRefreshes.taskId],
    createdColumn: integrationStatusRefreshes.createdAt,
    ownerFree: all,
  },
  {
    table: integrationChannelRebinds,
    keyColumns: [integrationChannelRebinds.bindingId],
    createdColumn: integrationChannelRebinds.createdAt,
    ownerFree: all,
  },
  {
    table: integrationLoopSeedDemands,
    keyColumns: [integrationLoopSeedDemands.id],
    createdColumn: integrationLoopSeedDemands.createdAt,
    ownerFree: all,
    handler: expireLoopSeedDemand,
  },
  {
    table: externalFailureBlockedWork,
    keyColumns: [
      externalFailureBlockedWork.causeId,
      externalFailureBlockedWork.workKind,
      externalFailureBlockedWork.workId,
    ],
    createdColumn: externalFailureBlockedWork.blockedAt,
    ownerFree: sql`${externalFailureBlockedWork.taskId} IS NULL`,
    handler: expireBlockedExternalWork,
    planCases: blockedExternalWorkExpiryPlanCases,
  },
  {
    table: replicaPublicationRecoveries,
    keyColumns: [replicaPublicationRecoveries.id],
    createdColumn: replicaPublicationRecoveries.createdAt,
    ownerFree: all,
  },
  {
    table: canvasSyncRequests,
    keyColumns: [canvasSyncRequests.id],
    createdColumn: canvasSyncRequests.createdAt,
    ownerFree: all,
  },
  {
    table: documentSyncDrains,
    keyColumns: [documentSyncDrains.documentId],
    createdColumn: documentSyncDrains.createdAt,
    ownerFree: all,
    leaseColumns: [documentSyncDrains.claimUntil],
  },
  {
    table: documentBindingWork,
    keyColumns: [documentBindingWork.id],
    createdColumn: documentBindingWork.createdAt,
    ownerFree: all,
    leaseColumns: [
      documentBindingWork.leaseExpiresAt,
      documentBindingWork.providerDispatchLeaseUntil,
    ],
  },
  {
    table: integrationUserNotices,
    keyColumns: [integrationUserNotices.id],
    createdColumn: integrationUserNotices.createdAt,
    ownerFree: sql`${integrationUserNotices.sourceTaskId} IS NULL`,
  },
  {
    table: forgeIdentityPrompts,
    keyColumns: [forgeIdentityPrompts.id],
    createdColumn: forgeIdentityPrompts.createdAt,
    handler: expirePrompt,
    ownerFree: all,
  },
  {
    table: forgeSelfOperations,
    keyColumns: [forgeSelfOperations.id],
    createdColumn: forgeSelfOperations.createdAt,
    ownerFree: sql`${forgeSelfOperations.pushRequestId} IS NULL AND ${forgeSelfOperations.taskId} IS NULL`,
  },
  {
    table: resultInputInvalidationIntents,
    keyColumns: [resultInputInvalidationIntents.id],
    createdColumn: resultInputInvalidationIntents.createdAt,
    ownerFree: sql`${resultInputInvalidationIntents.taskId} IS NULL`,
    pageSize: 128,
    deleteByKey: true,
    leaseColumns: [resultInputInvalidationIntents.claimUntil],
  },
  {
    table: integrationActionReceipts,
    keyColumns: [integrationActionReceipts.id],
    createdColumn: integrationActionReceipts.createdAt,
    ownerFree: sql`${integrationActionReceipts.taskId} IS NULL`,
    discoveryPredicate: (now) => sql`NOT EXISTS (
      SELECT 1 FROM ${integrationActionReceiptSteps}
      WHERE ${integrationActionReceiptSteps.projectId} = ${integrationActionReceipts.projectId}
        AND ${integrationActionReceiptSteps.receiptId} = ${integrationActionReceipts.id}
        AND ${actionStepHasLiveLeaseSql(now)}
    )`,
    handler: expireIntegrationActionReceipt,
  },
  {
    table: slackCanvasPublicationDocuments,
    keyColumns: [slackCanvasPublicationDocuments.id],
    createdColumn: slackCanvasPublicationDocuments.createdAt,
    ownerFree: sql`${slackCanvasPublicationDocuments.materializedAt} IS NULL`,
  },
  {
    table: runtimeSignalReceipts,
    keyColumns: [runtimeSignalReceipts.runtimeId, runtimeSignalReceipts.signalId],
    createdColumn: runtimeSignalReceipts.createdAt,
    ownerFree: all,
    leaseColumns: [runtimeSignalReceipts.leaseExpiresAt],
    handler: expireRuntimeSignalReceipt,
  },
  {
    table: runtimeSignalRejections,
    keyColumns: [runtimeSignalRejections.runtimeId, runtimeSignalRejections.signalId],
    createdColumn: runtimeSignalRejections.firstRejectedAt,
    ownerFree: all,
  },
  {
    table: pendingInputCancellations,
    keyColumns: [pendingInputCancellations.id],
    createdColumn: pendingInputCancellations.createdAt,
    ownerFree: all,
    discoveryPredicate: (now) =>
      sql`(${pendingInputCancellations.claimToken} IS NULL OR ${pendingInputCancellations.claimUntil} < ${now})`,
  },
];
