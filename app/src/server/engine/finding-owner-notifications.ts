import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  ownerNotificationIntents,
  pendingAgentInputs,
  validationFindings,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import type { Tx } from "@/server/task-state/tx";

export interface FindingOwnerDecisionInput {
  id: string;
  deliveryAttemptId: string | null;
  sentSpawnIncarnationId: string | null;
}

/**
 * Every member of the finding's lineage. An owner intent names the member that
 * was open when the coordinator escalated, which need not be the row an owner
 * action addresses now.
 */
async function lineageMemberIds(tx: Tx, findingId: string): Promise<string[]> {
  const [row] = await tx
    .select({ rootId: validationFindings.lineageRootFindingId })
    .from(validationFindings)
    .where(eq(validationFindings.id, findingId))
    .limit(1);
  if (!row) return [findingId];
  const members = await tx
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(eq(validationFindings.lineageRootFindingId, row.rootId));
  return members.map((member) => member.id);
}

/**
 * Lock the `finding-decision:<decisionId>` inputs that ask an owner to decide
 * this finding's lineage. Callers take them before the finding decision so a
 * rejection or an answer can withdraw them in the same transaction.
 */
export async function lockFindingOwnerDecisionInputs(
  tx: Tx,
  findingId: string,
): Promise<FindingOwnerDecisionInput[]> {
  const memberIds = await lineageMemberIds(tx, findingId);
  const intents = await tx
    .select({ decisionId: ownerNotificationIntents.decisionId })
    .from(ownerNotificationIntents)
    .where(inArray(ownerNotificationIntents.findingId, memberIds));
  if (intents.length === 0) return [];
  return tx
    .select({
      id: pendingAgentInputs.id,
      deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
      sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
    })
    .from(pendingAgentInputs)
    .where(
      inArray(
        pendingAgentInputs.notificationId,
        intents.map((intent) => `finding-decision:${intent.decisionId}`),
      ),
    )
    .orderBy(pendingAgentInputs.id)
    .for("update");
}

/**
 * A decided finding no longer asks anyone for a decision: drop the owner
 * prompts already queued and consume every unconsumed owner intent of the
 * lineage, so the goalie flush never delivers one later.
 */
export async function withdrawFindingOwnerNotifications(
  tx: Tx,
  input: { findingId: string; inputs: readonly FindingOwnerDecisionInput[] },
): Promise<void> {
  const memberIds = await lineageMemberIds(tx, input.findingId);
  const intents = await tx
    .select()
    .from(ownerNotificationIntents)
    .where(inArray(ownerNotificationIntents.findingId, memberIds))
    .orderBy(ownerNotificationIntents.id)
    .for("update");
  for (const pending of input.inputs) {
    await terminallyRemovePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(pending),
      reason: "dropped",
      cause: "refused",
    });
  }
  const consumedAt = new Date();
  for (const intent of intents) {
    if (intent.consumedAt !== null) continue;
    const consumed = await tx
      .update(ownerNotificationIntents)
      .set({ consumedAt })
      .where(
        and(
          eq(ownerNotificationIntents.id, intent.id),
          isNull(ownerNotificationIntents.consumedAt),
        ),
      )
      .returning({ id: ownerNotificationIntents.id });
    if (consumed.length !== 1) {
      throw new McpToolError("finding owner decision changed while the decision was prepared");
    }
  }
}
