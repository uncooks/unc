import { eq } from "drizzle-orm";
import { isJsonObject, jsonStringField } from "@/lib/json-value";
import { slackDmTitleProjections } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { EventTypeSpec, InboxOccurrence, MaterializationContext } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import { installDecisionGroupContinuation } from "../routing/decision-continuation";
import { sanitizeDisplayName } from "./display-name";

const firstLine = (inbox: InboxOccurrence) =>
  (inbox.envelope.text ?? "").split("\n", 1)[0]?.trim() ?? "";
function placeholder(inbox: InboxOccurrence) {
  const name = isJsonObject(inbox.payload) ? jsonStringField(inbox.payload, "senderName") : null;
  return `DM with ${sanitizeDisplayName(name ?? "") || inbox.actor.providerUserId}`;
}
export const slackDmTitlePolicy: NonNullable<EventTypeSpec["taskTitle"]> = {
  initial(inbox, config) {
    return config.action === "create" &&
      config.title === "{event.text}" &&
      firstLine(inbox).length < 12
      ? placeholder(inbox)
      : null;
  },
  async promote(tx, { inbox, task }) {
    if (firstLine(inbox).length < 12) return null;
    const [row] = await tx
      .select()
      .from(slackDmTitleProjections)
      .where(eq(slackDmTitleProjections.taskId, task.id));
    if (
      !row ||
      row.settledAt ||
      row.installationId !== inbox.connectionKey ||
      row.providerUserId !== inbox.actor.providerUserId
    )
      return null;
    return {
      expectedTitle: row.placeholder,
      title: firstLine(inbox),
      async settle(ownerTx, applied) {
        await ownerTx
          .update(slackDmTitleProjections)
          .set({ settledAt: dbNow(), promoted: applied })
          .where(eq(slackDmTitleProjections.taskId, task.id));
      },
    };
  },
};
export async function materializeSlackDm(tx: Tx, context: MaterializationContext) {
  if (context.inbox.provider !== "slack" || context.inbox.eventType !== "slack.dm_message") return;
  await installDecisionGroupContinuation(tx, context);
  if (
    context.revision.action !== "create" ||
    context.revision.title !== "{event.text}" ||
    firstLine(context.inbox).length >= 12
  )
    return;
  await tx
    .insert(slackDmTitleProjections)
    .values({
      taskId: context.task.id,
      installationId: context.inbox.connectionKey,
      providerUserId: context.inbox.actor.providerUserId,
      placeholder: placeholder(context.inbox),
    })
    .onConflictDoNothing();
}
