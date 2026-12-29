import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
} from "@/server/db/schema";
import { applyStateFact } from "@/server/integrations/slack/state-facts";
import type { SlackInstallationFence } from "@/server/integrations/slack/provider-storage";

export async function seedSlackRateLimitFact(
  db: AppDb,
  fence: SlackInstallationFence,
  minute: number,
) {
  const scope = {
    accountId: fence.accountId,
    provider: "slack",
    connectionKey: fence.accountIntegrationId,
    occurrenceId: ulid(),
    payloadHash: "0".repeat(64),
  };
  const [receipt] = await db.insert(integrationReceipts).values(scope).returning();
  if (!receipt) throw new Error("Missing Slack receipt");
  const actor = { providerUserId: "U1", isBot: false, machine: false };
  const receivedAt = new Date();
  const [inbox] = await db
    .insert(integrationInbox)
    .values({
      ...scope,
      eventClass: "provider_state_fact",
      eventType: "slack.state",
      actor,
      envelope: {
        provider: "slack",
        type: "slack.state",
        actor,
        subject: {},
        receivedAt: receivedAt.toISOString(),
      },
      payload: {
        type: "app_rate_limited",
        minute,
        lifecycleRevision: fence.lifecycleRevision,
        accessRevision: fence.accessRevision,
      },
      receivedAt,
      accessTarget: { kind: "slack_state", frozen: {} },
    })
    .returning();
  if (!inbox) throw new Error("Missing Slack inbox occurrence");
  const [delivery] = await db
    .insert(integrationInboxDeliveries)
    .values({
      inboxId: inbox.id,
      accountId: fence.accountId,
      receiptId: receipt.id,
    })
    .returning();
  if (!delivery) throw new Error("Missing Slack inbox delivery");
  return (db: AppDb) => db.transaction((tx) => applyStateFact(tx, { inbox, delivery }));
}
