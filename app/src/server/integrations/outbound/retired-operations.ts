import { unresolvedRemoteSend } from "./forge-lane";
import { isAddressed } from "../routing/address";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  integrationOutbox,
  integrationInbox,
  integrationInboxDeliveries,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import type { OutboxRow } from "../routing/registry";
import { effectiveInbox } from "../routing/occurrence-preparation";
import { automaticResultDestinationAllowed } from "./channels";
import { readResultAudienceContext, type ResultAudienceContext } from "./result-audience";

export type RetirementRow = OutboxRow & {
  task?: typeof tasks.$inferSelect;
  channel?: typeof taskChannels.$inferSelect;
  identityAddressed?: boolean;
  audience?: ResultAudienceContext;
};

/** Pure policy shared by dispatch, reconciliation, repair and cleanup migration. */
export function isRetiredOperation(row: RetirementRow): boolean {
  if (unresolvedRemoteSend(row)) return false;
  if (row.op === "identity_prompt" && row.identityAddressed === false) return true;
  if (/^(question-notice:|question-answer:|slack-question-card:)/.test(row.idempotencyKey))
    return true;
  if (
    row.op === "status" &&
    row.destination.provider !== "slack" &&
    row.destination.provider !== "outgoing_webhook" &&
    (["github", "gitlab"].includes(row.destination.provider) ||
      ("text" in row.payload && Boolean(row.payload.text)))
  )
    return true;
  return Boolean(
    !row.disclosureGrantId &&
    row.task &&
    row.channel &&
    (!row.audience || !automaticResultDestinationAllowed(row.audience, row.channel, row)),
  );
}

/** No provider calls or failure hooks. Claimed callers supply their live lease fence. */
export async function retireOutboxOperation(
  db: AppDb | Tx,
  row: OutboxRow,
  fence?: SQL,
): Promise<OutboxRow | null> {
  if (unresolvedRemoteSend(row)) return null;
  const run = async (tx: Tx) => {
    const [task] = row.taskId ? await tx.select().from(tasks).where(eq(tasks.id, row.taskId)) : [];
    const [channel] = row.channelId
      ? await tx.select().from(taskChannels).where(eq(taskChannels.id, row.channelId))
      : [];
    let identityAddressed: boolean | undefined;
    const holdId = row.identityHoldId ?? row.deliveryId;
    if (row.op === "identity_prompt" && holdId) {
      const [source] = await tx
        .select({ inbox: integrationInbox, delivery: integrationInboxDeliveries })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(eq(integrationInboxDeliveries.id, holdId));
      if (source) {
        identityAddressed = isAddressed(effectiveInbox(source.inbox, source.delivery));
      }
    }
    const audience = task
      ? await readResultAudienceContext(tx, task, channel ? [channel] : [])
      : undefined;
    if (!isRetiredOperation({ ...row, task, channel, identityAddressed, audience })) return null;
    const [retired] = await tx
      .update(integrationOutbox)
      .set({
        status: "superseded",
        lastErrorCode: "retired_operation",
        dueAt: null,
        retryAfter: null,
        claimToken: null,
        claimExpiresAt: null,
        reconcileDueAt: null,
        reconcileRetryAfter: null,
        reconcileClaimToken: null,
        reconcileClaimExpiresAt: null,
        updatedAt: dbNow(),
      })
      .where(
        and(
          eq(integrationOutbox.id, row.id),
          fence ??
            and(
              eq(integrationOutbox.status, row.status),
              sql`${integrationOutbox.claimToken} is not distinct from ${row.claimToken}`,
              sql`${integrationOutbox.reconcileClaimToken} is not distinct from ${row.reconcileClaimToken}`,
            ),
        ),
      )
      .returning();
    // A classified retired row must never reach a preparer, even if its lease moved.
    return retired ?? { ...row, status: "superseded" as const, lastErrorCode: "retired_operation" };
  };
  return "rollback" in db ? run(db) : db.transaction(run);
}
