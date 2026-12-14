import { and, eq, gt, sql } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import { taskEffects, webhookEffectStages } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "./claim";

/** Checkpoint writes share the transaction that queues the next durable action. */
export async function advanceWebhookEffectStage(
  tx: Tx,
  effect: TaskEffectRow,
  stage: string,
  result: JsonObject,
): Promise<void> {
  if (!effect.leaseToken) throw new Error("Webhook effect has no lease");
  const [owner] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, effect.id),
        eq(taskEffects.state, "leased"),
        eq(taskEffects.leaseToken, effect.leaseToken),
        gt(taskEffects.leaseExpiresAt, sql`now()`),
      ),
    )
    .for("update")
    .limit(1);
  if (!owner) throw new Error("Webhook effect lease lost");
  await tx
    .insert(webhookEffectStages)
    .values({
      effectId: effect.id,
      stage,
      result,
      leaseToken: effect.leaseToken,
      updatedAt: sql`date_trunc('milliseconds', now())`,
    })
    .onConflictDoUpdate({
      target: webhookEffectStages.effectId,
      set: {
        stage,
        result,
        leaseToken: effect.leaseToken,
        updatedAt: sql`date_trunc('milliseconds', now())`,
      },
    });
}
