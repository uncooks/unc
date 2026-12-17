import { isDeepStrictEqual } from "node:util";
import { eq, and } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/server/task-state/tx";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { tasks, taskChannels, integrationOutbox, forgeChannelComments } from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";
import type { RemoteAnchor } from "@/server/git/remote-connection";
import type { ProviderOperation } from "@/server/runtime/protocol";
import type { OutboxReceipt } from "@/server/db/json-types";
import type { OutboxRow } from "../routing/registry";
import { assertDisclosureSend } from "../outbound/disclosure-grants";
import { forgeReplyCoordinatesSchema } from "./contracts";
import { lockReplyAttachments, verifiedReply } from "./reply-authority";
import { forgeCheckpointSchema } from "./outbox-reconcile";

export async function lockReplyOwner(tx: Tx, row: OutboxRow) {
  const c = forgeReplyCoordinatesSchema.safeParse(row.destination.coordinates).data;
  if (
    !c ||
    !row.projectId ||
    !row.taskId ||
    !row.channelId ||
    row.actor?.kind !== "agent" ||
    row.op !== "post" ||
    row.destination.provider !== c.authority.provider ||
    !(await lockReplyAttachments(tx, c))
  )
    return false;
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, row.taskId), eq(tasks.projectId, row.projectId)))
    .for(TASK_ROW_LOCK);
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, row.channelId), eq(taskChannels.taskId, row.taskId)))
    .for("update");
  if (
    !task ||
    !channel ||
    !isDeepStrictEqual(verifiedReply(channel, row.accountId, row.projectId), c) ||
    channel.logicalKey !== row.destination.logicalKey ||
    channel.accessRevision !== row.accessRevision ||
    channel.bindingRevision !== row.bindingRevision
  )
    return false;
  await assertDisclosureSend(tx, row);
  return true;
}
export function checkpoint(row: OutboxRow) {
  const cp = forgeCheckpointSchema.safeParse(row.providerCheckpoint).data;
  return cp &&
    cp.opId === row.id &&
    cp.resendCount === row.resendCount &&
    cp.marker === `<!-- unc:outbox:${row.id} -->` &&
    !cp.commentId &&
    isDeepStrictEqual(cp.coordinates, row.destination.coordinates)
    ? cp
    : null;
}
export async function checkReplyFrame(
  tx: Tx,
  anchor: RemoteAnchor,
  op: ProviderOperation,
  id: string,
  token: string,
) {
  const [snapshot] = await tx.select().from(integrationOutbox).where(eq(integrationOutbox.id, id));
  if (!snapshot || !(await lockReplyOwner(tx, snapshot))) throw new CoverageChangedError();
  const [row] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, id))
    .for("update", { noWait: true });
  if (!row || !isDeepStrictEqual(row, snapshot)) throw new CoverageChangedError();
  const c = forgeReplyCoordinatesSchema.parse(row.destination.coordinates);
  if (!isDeepStrictEqual(c.authority.anchor, anchor)) throw new CoverageChangedError();
  const sending = row.claimToken === token && row.status === "sending";
  if (op.type === "getPostingIdentity" && sending) {
    const app = anchor.kind === "github_app" ? await loadGithubAppCredentials(tx) : null;
    if ((anchor.kind !== "github_app" || app) && op.appSlug === app?.slug) return;
  }
  if (
    (op.type === "getCommentTarget" ||
      op.type === "postComment" ||
      op.type === "findCommentByMarker") &&
    op.target.kind === c.targetKind &&
    op.target.number === c.number
  ) {
    if (op.type === "getCommentTarget" && row.claimToken === token && row.status === "pending")
      return;
    const cp = checkpoint(row);
    if (
      cp &&
      op.type === "postComment" &&
      sending &&
      "op" in row.payload &&
      row.payload.op === "post" &&
      op.body === `${row.payload.text}\n\n${cp.marker}`
    )
      return;
    if (
      cp &&
      op.type === "findCommentByMarker" &&
      row.status === "unconfirmed" &&
      row.reconcileClaimToken === token &&
      op.authorId === cp.authorId &&
      op.marker === cp.marker &&
      Date.now() >= cp.reconcileAfter
    )
      return;
  }
  throw new CoverageChangedError();
}

export async function recordReplyReceipt(
  tx: Tx,
  op: OutboxRow,
  live: OutboxRow,
  receipt?: OutboxReceipt,
) {
  const cp = checkpoint(live);
  const comment = z
    .object({ commentId: z.string(), url: z.string(), authorId: z.string(), marker: z.string() })
    .safeParse(receipt?.providerReceipt).data;
  if (
    !cp ||
    !live.channelId ||
    !comment ||
    cp.marker !== comment.marker ||
    cp.authorId !== comment.authorId ||
    op.channelId !== live.channelId ||
    op.taskId !== live.taskId ||
    op.projectId !== live.projectId ||
    op.accountId !== live.accountId ||
    !isDeepStrictEqual(op.payload, live.payload) ||
    !isDeepStrictEqual(op.destination, live.destination) ||
    !isDeepStrictEqual(op.actor, live.actor) ||
    live.disclosureGrantId !== op.disclosureGrantId ||
    live.disclosureGeneration !== op.disclosureGeneration
  )
    return false;
  const [inserted] = await tx
    .insert(forgeChannelComments)
    .values({
      channelId: live.channelId,
      role: "message",
      outboxOpId: live.id,
      ...comment,
      reconcileAfter: new Date(cp.reconcileAfter),
    })
    .onConflictDoNothing()
    .returning();
  return !!inserted;
}
