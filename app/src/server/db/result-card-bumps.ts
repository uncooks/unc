/** Result projection demand is written in the same transaction as its lifecycle fact. */
import type { TaskLifecycleEventPayload } from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  armResultNotice,
  refreshPublishedResultNoticesForDocument,
} from "@/server/integrations/outbound/result-notices";

type CardWriter = Tx | AppDb;

/** Ask for one more in-place update of every live card of this attempt. */
export async function bumpResultCards(tx: CardWriter, attemptId: string): Promise<void> {
  await armResultNotice(tx, { attemptId });
}

/**
 * Refresh every live card whose attempt published this document: a committed
 * review with an exact `document_publication` selection and a `document_proposal` item on the document.
 * Canvas binding and mirror writers call this last, after binding and work locks.
 */
export async function bumpPublishedResultCardsForDocument(
  tx: CardWriter,
  documentId: string,
): Promise<void> {
  await refreshPublishedResultNoticesForDocument(tx, documentId);
}

/** Ask for deletion of every card of this attempt. Nothing else runs on it afterwards. */
export async function requestResultCardDeletion(tx: CardWriter, attemptId: string): Promise<void> {
  await armResultNotice(tx, { attemptId, deleted: true });
}

/**
 * The Result attempt a task lifecycle fact is about: top-level `attemptId`
 * (Result facts), `owner.attemptId` (ResultValidation*, ValidationUnavailable),
 * or `target.attemptId` (RoundSettled), each only for `kind: "result"`.
 */
export function lifecycleFactResultAttemptId(payload: TaskLifecycleEventPayload): string | null {
  if ("attemptId" in payload) return payload.attemptId;
  if ("owner" in payload && payload.owner.kind === "result") return payload.owner.attemptId;
  if ("target" in payload && payload.target.kind === "result") return payload.target.attemptId;
  return null;
}

/** Apply the card mark one applied task lifecycle fact implies. */
export async function markResultCardsForLifecycleFact(
  tx: CardWriter,
  payload: TaskLifecycleEventPayload,
): Promise<void> {
  const attemptId = lifecycleFactResultAttemptId(payload);
  if (attemptId === null) return;
  if (payload.type === "ResultInvalidated") {
    await requestResultCardDeletion(tx, attemptId);
    return;
  }
  await bumpResultCards(tx, attemptId);
}
