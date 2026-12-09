import { and, eq } from "drizzle-orm";
import { members } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { enqueueOutboxOp } from "../outbound/enqueue";
import { createIntegrationUserNotice } from "../outbound/user-notices";
import { lockRoutingAccountPrefix } from "./access-fence";
import {
  getIntegrationProvider,
  narrowSenderResolution,
  type InboxDelivery,
  type InboxOccurrence,
} from "./registry";

/** The refusal and its recipient-authorized notice commit together, before delivery-row locking. */
export async function notifyProjectSelectionRefusal(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  reason: string,
): Promise<void> {
  if (
    !delivery.routingTrace.some(
      (entry) => entry.step === "project_selection" && entry.reason === reason,
    ) ||
    inbox.actor.machine ||
    inbox.actor.isBot
  )
    return;
  const provider = getIntegrationProvider(inbox.provider);
  if (!provider.connectionUser?.supportedOps.includes("user_notice")) return;
  await lockRoutingAccountPrefix(tx, [inbox.accountId]);
  const userId =
    inbox.actor.uncUserId ?? narrowSenderResolution(await provider.resolveSender?.(tx, inbox));
  if (!userId) return;
  const [member] = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.organizationId, inbox.accountId), eq(members.userId, userId)));
  if (!member) return;
  const connection = {
    accountId: inbox.accountId,
    provider: inbox.provider,
    connectionKey: inbox.connectionKey,
  };
  const idempotencyKey = `project-refusal:${delivery.id}`;
  const notice = await createIntegrationUserNotice(tx, {
    connection,
    principalUserId: userId,
    recipientProviderUserId: inbox.actor.providerUserId,
    accessTarget: inbox.accessTarget,
    body: "I can't start a conversation because no project is selected. Set a default project for this connection, or mention me from a project-bound channel, then resend your message.",
    idempotencyKey,
  });
  await enqueueOutboxOp(tx, {
    subject: {
      kind: "connection_user",
      connection,
      recipientProviderUserId: inbox.actor.providerUserId,
      authorization: { notice: notice.id },
    },
    op: "user_notice",
    payload: { op: "user_notice", noticeId: notice.id },
    actor: { kind: "system" },
    idempotencyKey,
  });
}
