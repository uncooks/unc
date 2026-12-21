import { readResultAudienceContext, resultAudienceAllowed } from "../outbound/result-audience";
import { lockDisclosureGrant } from "../outbound/disclosure-grants";
import { resultAttempts } from "@/server/db/schema";
import { forgeReplyOperation, stagedPrompt } from "../outbound/forge-lane";
import { authorizePrompt, promptMessage } from "./prompt";
import { forgePromptCoordinatesSchema } from "./contracts";
import { forgeIdentityPrompts } from "@/server/db/schema";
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

export async function lockReplyOwner(tx: Tx, row: OutboxRow, purpose: "send" | "receipt") {
  const c = forgeReplyCoordinatesSchema.safeParse(row.destination.coordinates).data;
  if (
    !c ||
    !row.projectId ||
    !row.taskId ||
    !row.channelId ||
    !forgeReplyOperation(row) ||
    row.destination.provider !== c.authority.provider ||
    !(await lockReplyAttachments(tx, c))
  )
    return false;
  const [task] = await tx
    .select({ id: tasks.id, integrationOriginChannelKey: tasks.integrationOriginChannelKey })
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
  if (row.op === "result_card") {
    if (row.disclosureGrantId && row.disclosureGeneration !== null) {
      const grant = await lockDisclosureGrant(
        tx,
        { grantId: row.disclosureGrantId, generation: row.disclosureGeneration },
        task.id,
      );
      if (
        grant.accountId !== row.accountId ||
        !grant.destinationChannelIds.includes(row.channelId) ||
        !channel.result ||
        channel.privacy !== "public" ||
        channel.side ||
        channel.kind !== "pr_comment" ||
        grant.purpose !== "result" ||
        grant.target.kind !== "result_attempt" ||
        !("op" in row.payload) ||
        row.payload.op !== "result_card" ||
        row.payload.attemptId !== grant.target.id ||
        row.payload.text !== grant.consentSnapshot?.resultSummary
      )
        return false;
      const [attempt] = await tx
        .select({ number: resultAttempts.attemptNumber })
        .from(resultAttempts)
        .where(and(eq(resultAttempts.taskId, task.id), eq(resultAttempts.id, grant.target.id)));
      if (!attempt || String(attempt.number) !== grant.target.revision) return false;
    } else if (
      !resultAudienceAllowed(await readResultAudienceContext(tx, task, [channel]), channel)
    )
      return false;
  }
  if (purpose === "send") await assertDisclosureSend(tx, row);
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
  taskless: boolean,
) {
  const [snapshot] = await tx.select().from(integrationOutbox).where(eq(integrationOutbox.id, id));
  if (!snapshot) throw new CoverageChangedError();
  const prompt = stagedPrompt(snapshot);
  if (taskless !== prompt) throw new CoverageChangedError();
  const coordinates = prompt
    ? await authorizePrompt(tx, snapshot, snapshot.status === "unconfirmed" ? "reconcile" : "send")
    : null;
  if (
    prompt
      ? !coordinates
      : !(await lockReplyOwner(
          tx,
          snapshot,
          op.type === "findCommentByMarker" ? "receipt" : "send",
        ))
  )
    throw new CoverageChangedError();
  const [row] = await tx
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, id))
    .for("update", { noWait: true });
  if (!row || !isDeepStrictEqual(row, snapshot)) throw new CoverageChangedError();
  const c = coordinates ?? forgeReplyCoordinatesSchema.parse(row.destination.coordinates);
  if (prompt && row.status !== "pending") {
    const [reservation] = await tx
      .select()
      .from(forgeIdentityPrompts)
      .where(eq(forgeIdentityPrompts.outboxOpId, id))
      .for("share");
    if (
      !reservation ||
      reservation.state === "sent" ||
      !isDeepStrictEqual(reservation.coordinates, c)
    )
      throw new CoverageChangedError();
  }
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
    if (prompt && cp) {
      if (
        op.type === "getCommentTarget" &&
        row.status === "unconfirmed" &&
        row.reconcileClaimToken === token &&
        Date.now() >= cp.reconcileAfter
      )
        return;
      if (
        op.type === "postComment" &&
        sending &&
        op.body === promptMessage(anchor.provider) + "\n\n" + cp.marker
      )
        return;
    }
    if (
      cp &&
      op.type === "postComment" &&
      sending &&
      "op" in row.payload &&
      (row.payload.op === "post" || row.payload.op === "result_card") &&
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
    (!live.channelId && !stagedPrompt(live)) ||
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
  if (stagedPrompt(live)) {
    const c = forgePromptCoordinatesSchema.safeParse(cp.coordinates).data;
    if (
      !c ||
      live.identityHoldId !== c.prompt.holdId ||
      live.recipientProviderUserId !== c.prompt.sender ||
      op.identityHoldId !== live.identityHoldId ||
      op.id !== live.id ||
      op.resendCount !== live.resendCount
    )
      return false;
    const [saved] = await tx
      .update(forgeIdentityPrompts)
      .set({ state: "sent" })
      .where(
        and(
          eq(forgeIdentityPrompts.outboxOpId, live.id),
          eq(forgeIdentityPrompts.coordinates, c),
          eq(forgeIdentityPrompts.providerUserId, c.prompt.sender),
        ),
      )
      .returning();
    return !!saved;
  }
  if (!live.channelId) return false;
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
