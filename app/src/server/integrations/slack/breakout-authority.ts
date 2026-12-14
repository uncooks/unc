import { and, eq } from "drizzle-orm";
import { externalIdentities, projects, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { isEligibleUncUser } from "../routing/eligibility";
import type { OutboundDestinationInput } from "../routing/registry";
import { currentSlackBreakout, readSlackBreakout } from "./channel-offer-storage";

/** Mutable intent facts are re-read after the processor takes the task lock. */
export async function checkSlackBreakoutSend(tx: Tx, input: OutboundDestinationInput) {
  if (
    input.subject !== "task_user" ||
    !("op" in input.outboxRow.payload) ||
    input.outboxRow.payload.op !== "open_private_channel"
  )
    return { refused: "destination_unauthorized" as const };
  const [task] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(tasks.id, input.taskId),
        eq(tasks.projectId, input.projectId),
        eq(projects.accountId, input.accountId),
      ),
    );
  if (!task) return { refused: "destination_unauthorized" as const };
  const row = await readSlackBreakout(tx, input.outboxRow.payload.intentId);
  const latest = row
    ? await currentSlackBreakout(tx, row.intent.taskId, row.intent.ownerUserId)
    : null;
  if (
    !row ||
    latest?.id !== row.intent.id ||
    !["pending", "attached"].includes(row.intent.state) ||
    row.intent.ownerUserId !== input.principalUserId ||
    row.intent.providerUserId !== input.recipientProviderUserId ||
    row.intent.taskId !== input.taskId ||
    row.offer.taskId !== input.taskId ||
    row.source.taskId !== input.taskId ||
    row.source.status === "closed" ||
    row.source.privacy !== "public" ||
    row.source.side ||
    row.source.coordinates.installationId !== input.connection.connectionKey ||
    row.source.provider !== "slack"
  )
    return { refused: "destination_unauthorized" as const };
  return { ok: true as const };
}
export async function lockSlackBreakoutOwner(
  tx: Tx,
  input: Extract<OutboundDestinationInput, { subject: "task_user" }>,
  workspaceId: string,
) {
  const [identity] = await tx
    .select()
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, input.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, workspaceId),
        eq(externalIdentities.externalUserId, input.recipientProviderUserId),
        eq(externalIdentities.userId, input.principalUserId),
      ),
    )
    .for("share");
  return (
    Boolean(identity) &&
    isEligibleUncUser(tx, {
      accountId: input.accountId,
      projectId: input.projectId,
      userId: input.principalUserId,
    })
  );
}
