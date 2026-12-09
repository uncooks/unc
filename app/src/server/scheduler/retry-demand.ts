import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import {
  tasks,
  events,
  ownerNotificationIntents,
  validationRounds,
  userNotifications,
  pollGuardrailEpisodes,
  runtimes,
  agents,
  providerEventReceipts,
  artifacts,
  memoryGraphWork,
  accountIntegrations,
  projectIntegrations,
  documentSyncDrains,
} from "@/server/db/schema";
import { mergeDueDemandSql } from "./due-work";

const gates = new Map<PgColumn, { notBefore: PgColumn; gaveUpAt?: PgColumn }>([
  [
    tasks.reviewNotifyDueAt,
    { notBefore: tasks.reviewNotifyRetryNotBefore, gaveUpAt: tasks.reviewNotifyRetryGaveUpAt },
  ],
  [
    tasks.quiescenceDueAt,
    { notBefore: tasks.quiescenceRetryNotBefore, gaveUpAt: tasks.quiescenceRetryGaveUpAt },
  ],
  [
    tasks.conditionCheckDueAt,
    { notBefore: tasks.conditionCheckRetryNotBefore, gaveUpAt: tasks.conditionCheckRetryGaveUpAt },
  ],
  [
    tasks.taskDataRetentionDueAt,
    {
      notBefore: tasks.taskDataRetentionRetryNotBefore,
      gaveUpAt: tasks.taskDataRetentionRetryGaveUpAt,
    },
  ],
  [
    tasks.conversationRetentionDueAt,
    {
      notBefore: tasks.conversationRetentionRetryNotBefore,
      gaveUpAt: tasks.conversationRetentionRetryGaveUpAt,
    },
  ],
  [
    events.followupRepairAt,
    { notBefore: events.followupRetryNotBefore, gaveUpAt: events.followupRetryGaveUpAt },
  ],
  [
    ownerNotificationIntents.materializeAt,
    {
      notBefore: ownerNotificationIntents.materializeRetryNotBefore,
      gaveUpAt: ownerNotificationIntents.materializeRetryGaveUpAt,
    },
  ],
  [
    validationRounds.repairDueAt,
    {
      notBefore: validationRounds.repairRetryNotBefore,
      gaveUpAt: validationRounds.repairRetryGaveUpAt,
    },
  ],
  [
    userNotifications.conditionCheckAt,
    {
      notBefore: userNotifications.conditionCheckRetryNotBefore,
      gaveUpAt: userNotifications.conditionCheckRetryGaveUpAt,
    },
  ],
  [
    pollGuardrailEpisodes.retentionDueAt,
    {
      notBefore: pollGuardrailEpisodes.retentionRetryNotBefore,
      gaveUpAt: pollGuardrailEpisodes.retentionRetryGaveUpAt,
    },
  ],
  [runtimes.safetyCheckAt, { notBefore: runtimes.safetyRetryNotBefore }],
  [
    agents.strandedRepairAt,
    {
      notBefore: agents.strandedRepairRetryNotBefore,
      gaveUpAt: agents.strandedRepairRetryGaveUpAt,
    },
  ],
  [
    providerEventReceipts.repairDueAt,
    {
      notBefore: providerEventReceipts.repairRetryNotBefore,
      gaveUpAt: providerEventReceipts.repairRetryGaveUpAt,
    },
  ],
  [
    artifacts.ciNextCheckAt,
    { notBefore: artifacts.ciRetryNotBefore, gaveUpAt: artifacts.ciRetryGaveUpAt },
  ],
  [
    artifacts.mergeabilityNextCheckAt,
    {
      notBefore: artifacts.mergeabilityRetryNotBefore,
      gaveUpAt: artifacts.mergeabilityRetryGaveUpAt,
    },
  ],
  [
    memoryGraphWork.availableAt,
    { notBefore: memoryGraphWork.retryNotBefore, gaveUpAt: memoryGraphWork.retryGaveUpAt },
  ],
  [
    accountIntegrations.rosterScanDueAt,
    {
      notBefore: accountIntegrations.rosterRetryNotBefore,
      gaveUpAt: accountIntegrations.rosterRetryGaveUpAt,
    },
  ],
  [
    accountIntegrations.teardownNextAttemptAt,
    {
      notBefore: accountIntegrations.teardownRetryNotBefore,
      gaveUpAt: accountIntegrations.teardownRetryGaveUpAt,
    },
  ],
  [
    projectIntegrations.teardownNextAttemptAt,
    {
      notBefore: projectIntegrations.teardownRetryNotBefore,
      gaveUpAt: projectIntegrations.teardownRetryGaveUpAt,
    },
  ],
  [
    documentSyncDrains.dueAt,
    { notBefore: documentSyncDrains.retryNotBefore, gaveUpAt: documentSyncDrains.retryGaveUpAt },
  ],
]);

/** Resolve the job-specific gate for a producer's due column. */
export function mergeDueDemandForColumn(due: PgColumn, demand: SQL, replace = false): SQL {
  const gate = gates.get(due);
  if (!gate) throw new Error(`retry gate missing for ${due.name}`);
  return mergeDueDemandSql(
    replace ? sql`NULL::timestamptz` : due,
    demand,
    gate.notBefore,
    gate.gaveUpAt,
  );
}
