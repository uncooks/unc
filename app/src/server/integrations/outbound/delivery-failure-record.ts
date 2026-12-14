import { and, eq, isNull } from "drizzle-orm";
import {
  integrationDeliveryFailures,
  integrationOutbox,
  tasks,
  taskChannels,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { OutboxRow } from "../routing/registry";
import { readResultAudienceContext, resultAudienceAllowed } from "./result-audience";

export async function recordDeliveryFailure(
  tx: AppDbOrTx,
  op: OutboxRow,
  errorCode: string,
): Promise<void> {
  if (!op.taskId) return;
  let classification: "explicit_post" | "origin_result" | "system" = "system";
  if (op.actor?.kind === "agent" && ["post", "update", "create_root"].includes(op.op))
    classification = "explicit_post";
  else if (
    (op.op === "result_card" || (op.op === "update" && op.payload.automaticResult === true)) &&
    !op.disclosureGrantId &&
    op.channelId
  ) {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, op.taskId));
    const [channel] = await tx.select().from(taskChannels).where(eq(taskChannels.id, op.channelId));
    if (
      task &&
      channel &&
      resultAudienceAllowed(await readResultAudienceContext(tx, task, [channel]), channel)
    )
      classification = "origin_result";
  }
  await tx
    .insert(integrationDeliveryFailures)
    .values({
      outboxId: op.id,
      taskId: op.taskId,
      taskCycle: op.taskCycle,
      class: classification,
      errorCode: /^[a-z][a-z0-9_]{0,63}$/.test(errorCode) ? errorCode : "provider_rejected",
    })
    .onConflictDoNothing();
}

/**
 * A bootstrap root's own failure is `system`. Once that root has failed, each dependent
 * automatic Result card that also failed carries the delivery failure. Run after either
 * one fails, so the order in which they fail does not matter.
 */
export async function recordBootstrapResultFailures(
  tx: AppDbOrTx,
  op: Pick<OutboxRow, "id" | "op">,
): Promise<void> {
  if (op.op !== "create_root" && op.op !== "result_card") return;
  const [row] = await tx.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id));
  if (row?.status !== "failed" || row.resolution) return;
  if (row.op === "create_root") {
    if (row.actor?.kind === "agent") return;
    const cards = await tx
      .select()
      .from(integrationOutbox)
      .where(
        and(
          eq(integrationOutbox.dependsOnOpId, row.id),
          eq(integrationOutbox.op, "result_card"),
          eq(integrationOutbox.status, "failed"),
          isNull(integrationOutbox.resolution),
        ),
      );
    for (const card of cards)
      if (card.payload.automaticResult === true)
        await recordDeliveryFailure(tx, card, card.lastErrorCode ?? "root_failed");
    return;
  }
  if (row.op !== "result_card" || row.payload.automaticResult !== true || !row.dependsOnOpId)
    return;
  const [root] = await tx
    .select({ op: integrationOutbox.op, status: integrationOutbox.status })
    .from(integrationOutbox)
    .where(and(eq(integrationOutbox.id, row.dependsOnOpId), isNull(integrationOutbox.resolution)));
  if (root?.op === "create_root" && root.status === "failed")
    await recordDeliveryFailure(tx, row, row.lastErrorCode ?? "root_failed");
}
