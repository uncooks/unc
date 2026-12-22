import { exactTuple } from "./staged-repair";
import { and, eq, sql } from "drizzle-orm";
import { integrationReceipts } from "@/server/db/schema";
import { collectTaskEventPublication, insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import type { Tx } from "@/server/task-state/tx";

type TaskProof = string | null | undefined;

export async function readReceiptTaskId(
  tx: Tx,
  receiptId: string | null,
  stagedExhaustion = false,
): Promise<string | null> {
  if (!receiptId) return null;
  const [receipt] = await tx
    .select({ taskId: integrationReceipts.taskId })
    .from(integrationReceipts)
    .where(
      and(
        eq(integrationReceipts.id, receiptId),
        stagedExhaustion ? exactTuple(sql`integration_receipts`, receiptId) : undefined,
      ),
    );
  return receipt?.taskId ?? null;
}

/** Lock the candidate tasks together, before locking the delivery or mailbox subject. */
export async function lockFailureRecipientCandidates(
  tx: Tx,
  proofs: readonly TaskProof[],
  options?: { noWait?: boolean },
) {
  const candidates = new Set(proofs.filter((id): id is string => id != null));
  const rows = await lockTaskBatch(tx, candidates, options);
  const live = new Set(rows.map((row) => row.id));
  return {
    projects: new Map(rows.map((row) => [row.id, row.projectId])),
    /** Null indicates a proof moved; a missing candidate row instead indicates deletion. */
    verify(currentProofs: readonly TaskProof[]): Set<string> | null {
      const confirmed = new Set<string>();
      for (const id of currentProofs) {
        if (id == null) continue;
        if (!candidates.has(id)) return null;
        if (live.has(id)) confirmed.add(id);
      }
      return confirmed;
    },
  };
}

/** Settles only the chat side of failure; all supplied tasks must already be locked. */
export async function recordDeadLetterTaskEvents(
  tx: Tx,
  input: {
    deliveryId: string;
    provider: string;
    eventType: string;
    reason: "dead_letter" | "deferred_exhausted";
    ownerTaskIds: Iterable<string>;
  },
): Promise<void> {
  const { ownerTaskIds, ...payload } = input;
  for (const taskId of new Set(ownerTaskIds)) {
    const event = await insertTaskEventRowIfAbsent(tx, {
      taskId,
      agentId: null,
      eventType: "IntegrationDeliveryFailed",
      source: "system",
      dedupeKey: `integration-delivery-failed:${input.deliveryId}`,
      payload: { type: "IntegrationDeliveryFailed", ...payload },
    });
    if (event.inserted) await collectTaskEventPublication(tx, event.row);
  }
}
