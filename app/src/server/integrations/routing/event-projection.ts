import { publicRoutingRetryReason } from "./runtime-wait";
import { loopHistoryReason } from "@/server/db/loop-history";
import { and, eq, inArray, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationInbox, integrationOutbox } from "@/server/db/schema";
import { projectProviderValue } from "./channel-projection";
import type { InboxDelivery, InboxOccurrence } from "./registry";

export type LoopEvent = InboxDelivery & {
  refusalNoticeDelivery: Pick<
    typeof integrationOutbox.$inferSelect,
    "id" | "status" | "lastErrorCode"
  > | null;
  inbox: {
    provider: string | null;
    type: string | null;
    receivedAt: Date | null;
    createdAt: Date | null;
    envelope: InboxOccurrence["envelope"] | null;
    payload: InboxOccurrence["payload"] | null;
  };
};

/** Project members can inspect every event; provider credentials stay outside public DTOs. */
export async function projectLoopEvents(
  db: AppDb,
  deliveries: InboxDelivery[],
  suppliedInboxes: ReadonlyMap<string, InboxOccurrence | null> = new Map(),
): Promise<LoopEvent[]> {
  const inboxes = new Map(suppliedInboxes);
  const missingIds = [...new Set(deliveries.map((delivery) => delivery.inboxId))].filter(
    (id) => !inboxes.has(id),
  );
  if (missingIds.length) {
    for (const inbox of await db
      .select()
      .from(integrationInbox)
      .where(inArray(integrationInbox.id, missingIds)))
      inboxes.set(inbox.id, inbox);
  }
  // Notice identity is account-scoped, even when a page spans several accounts.
  const noticeKeys = new Map<string, string[]>();
  const noticeDeliveryIds = new Set<string>();
  for (const delivery of deliveries) {
    if (
      delivery.decision !== "refused" ||
      !delivery.routingTrace.some((entry) => entry.step === "project_selection")
    )
      continue;
    const keys = noticeKeys.get(delivery.accountId) ?? [];
    keys.push(`project-refusal:${delivery.id}`);
    noticeDeliveryIds.add(delivery.id);
    noticeKeys.set(delivery.accountId, keys);
  }
  const notices = noticeKeys.size
    ? await db
        .select({
          accountId: integrationOutbox.accountId,
          idempotencyKey: integrationOutbox.idempotencyKey,
          id: integrationOutbox.id,
          status: integrationOutbox.status,
          lastErrorCode: integrationOutbox.lastErrorCode,
        })
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.subjectKind, "connection_user"),
            eq(integrationOutbox.op, "user_notice"),
            or(
              ...[...noticeKeys].map(([accountId, keys]) =>
                and(
                  eq(integrationOutbox.accountId, accountId),
                  inArray(integrationOutbox.idempotencyKey, keys),
                ),
              ),
            ),
          ),
        )
    : [];
  const noticesByAccount = new Map<string, Map<string, LoopEvent["refusalNoticeDelivery"]>>();
  for (const notice of notices) {
    const byKey =
      noticesByAccount.get(notice.accountId) ??
      new Map<string, LoopEvent["refusalNoticeDelivery"]>();
    byKey.set(notice.idempotencyKey, {
      id: notice.id,
      status: notice.status,
      lastErrorCode: notice.lastErrorCode,
    });
    noticesByAccount.set(notice.accountId, byKey);
  }
  const result: LoopEvent[] = [];
  for (const delivery of deliveries) {
    const inbox = inboxes.get(delivery.inboxId);
    const refusalNoticeDelivery = noticeDeliveryIds.has(delivery.id)
      ? noticesByAccount.get(delivery.accountId)?.get(`project-refusal:${delivery.id}`)
      : null;
    const prepared = delivery.preparedOccurrence;
    result.push({
      ...delivery,
      failureOwnerTaskId: null,
      retryLastError: delivery.retryLastError && publicRoutingRetryReason(delivery.retryLastError),
      routingTrace: delivery.routingTrace.map((entry) => ({
        ...entry,
        reason: publicRoutingRetryReason(entry.reason),
      })),
      renderedIntent: delivery.renderedIntent?.taskMessage ? null : delivery.renderedIntent,
      reason: delivery.reason === null ? null : loopHistoryReason(delivery.reason),
      refusalNoticeDelivery: refusalNoticeDelivery ?? null,
      preparedOccurrence:
        prepared && inbox
          ? {
              ...prepared,
              payload: projectProviderValue(inbox.provider, prepared.payload),
              envelope: {
                ...prepared.envelope,
                subject: projectProviderValue(inbox.provider, prepared.envelope.subject),
              },
            }
          : prepared,
      inbox: {
        provider: inbox?.provider ?? null,
        type: inbox?.eventType ?? null,
        receivedAt: inbox?.receivedAt ?? null,
        createdAt: inbox?.createdAt ?? null,
        envelope: inbox
          ? {
              ...inbox.envelope,
              subject: projectProviderValue(inbox.provider, inbox.envelope.subject),
            }
          : null,
        payload: inbox ? projectProviderValue(inbox.provider, inbox.payload) : null,
      },
    });
  }
  return result;
}
