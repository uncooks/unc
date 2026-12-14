import type { AppDb } from "@/server/db/client";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { verifyCapabilityTarget } from "./capabilities";
import {
  getCapabilityHandler,
  getIntegrationProvider,
  narrowSenderResolution,
  type AuthorityCheck,
  type InboxOccurrence,
  type NormalizedOccurrence,
} from "./registry";

/** Ingress-only read validation; no successful result substitutes for transactional authority. */
export async function prevalidateCapabilityPress(
  db: AppDb,
  occurrence: NormalizedOccurrence,
): Promise<AuthorityCheck | undefined> {
  const target = occurrence.capabilityTarget;
  const handler = target ? getCapabilityHandler(target.kind) : null;
  if (!target || !handler?.prevalidate) return undefined;
  if (!verifyCapabilityTarget(target, await dueWorkTime(db)))
    return { refused: "invalid_capability" };
  const incoming = occurrence.envelope.actor;
  if (incoming.isBot || incoming.machine) return { refused: "context_only" };
  const inbox: InboxOccurrence = {
    ...occurrence,
    id: "prevalidation",
    createdAt: occurrence.receivedAt,
    eventType: occurrence.envelope.type,
    eventSubtype: occurrence.envelope.subtype ?? null,
    actor: incoming,
    capabilityTarget: target,
    accessTarget: { kind: "prevalidation", frozen: null },
    subjectKey: occurrence.subjectKey ?? null,
    conversationKey: occurrence.conversationKey ?? null,
    parentSubjectKey: occurrence.parentSubjectKey ?? null,
    subjectRevision: occurrence.subjectRevision ?? null,
    isDelete: occurrence.isDelete ?? false,
    reopenAuthority: occurrence.reopenAuthority ?? true,
    explicitTarget: occurrence.explicitTarget ?? null,
    attachments: occurrence.attachments ?? null,
    targetSubscriptionId: occurrence.targetSubscriptionId ?? null,
  };
  const provider = getIntegrationProvider(occurrence.provider);
  const userId = provider.resolveSender
    ? narrowSenderResolution(
        await db.transaction((tx) => provider.resolveSender?.(tx, inbox) ?? Promise.resolve(null)),
      )
    : incoming.uncUserId;
  if (!userId || (incoming.uncUserId && incoming.uncUserId !== userId))
    return { refused: "context_only" };
  try {
    return await handler.prevalidate(db, {
      occurrence,
      target,
      actor: Object.freeze({ ...incoming, uncUserId: userId }),
    });
  } catch {
    return { refused: "prevalidation_failed" };
  }
}
