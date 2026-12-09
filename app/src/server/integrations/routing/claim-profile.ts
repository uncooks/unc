import { taskChannels, projectLoopRevisions, type taskSubscriptions } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import type { LoopRevisionConfig } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import type { InboxOccurrence } from "./registry";
import { render } from "./template-language/render";

/** Resolve the immutable profile retained by a channel or routing claim. */
export async function readRoutingProfile(tx: Tx, revisionId: string | null, projectId?: string) {
  if (!revisionId) return;
  const [revision] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(
      and(
        eq(projectLoopRevisions.id, revisionId),
        projectId ? eq(projectLoopRevisions.projectId, projectId) : undefined,
      ),
    )
    .limit(1);
  return revision;
}

/** Follow-up revisions supply the reply profile for channels they attach. */
export async function readClaimRoutingProfile(
  tx: Tx,
  claim: typeof taskSubscriptions.$inferSelect,
) {
  const revision = await readRoutingProfile(tx, claim.loopRevisionId);
  if (
    revision?.config.action === "create" ||
    (revision?.config.action === "follow_up" &&
      claim.purpose === "continuation" &&
      claim.followupRow === "replies")
  )
    return revision;
  return undefined;
}

/** Channel continuations keep the message policy of their attaching revision. */
export function routingMessageTemplate(
  config: LoopRevisionConfig,
  eventType: string,
  claim?: Pick<typeof taskSubscriptions.$inferSelect, "followupRow">,
): string {
  if (config.action === "create") return config.followups[claim?.followupRow ?? "repeats"].message;
  if (claim?.followupRow === "replies") return config.channelReplies;
  const message = config.messages[eventType];
  if (message === undefined)
    throw new Error("Follow-up message is missing for the accepted event type");
  return message;
}

/** A selected channel without a live claim still retains its own immutable reply profile. */
export async function readChannelRoutingProfile(
  tx: Tx,
  task: import("./registry").RoutingTask,
  channelId?: string,
): Promise<import("./owner-delivery").OwnerRoutingProfile | null> {
  const [channel] = channelId
    ? await tx.select().from(taskChannels).where(eq(taskChannels.id, channelId))
    : [];
  if (channelId && (!channel || channel.taskId !== task.id || channel.status !== "active"))
    return null;
  const revision = await readRoutingProfile(tx, channel?.loopRevisionId ?? task.loopRevisionId);
  return revision ? { task, revision, channelId, followupRow: "replies" } : null;
}

/** A follow-up whose message renders blank and carries no attachments delivers nothing. */
export function isEmptyRoutingMessage(
  config: LoopRevisionConfig,
  inbox: Pick<InboxOccurrence, "eventType" | "envelope" | "payload" | "attachments">,
  claim?: Pick<typeof taskSubscriptions.$inferSelect, "followupRow">,
  taskSnapshot?: JsonObject,
): boolean {
  if (inbox.attachments?.length) return false;
  const template = routingMessageTemplate(config, inbox.eventType, claim);
  return !render(
    template,
    { event: inbox.envelope, payload: inbox.payload, task: taskSnapshot },
    { mode: "plain" },
  ).text.trim();
}
