import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { taskEffects } from "@/server/db/schema";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import type { TaskEffectRow } from "./claim";

export const effectDispatchWitnessSchema = z.object({
  effectId: z.string(),
  leaseToken: z.string(),
  identity: z.string(),
});

function identity(effect: TaskEffectRow): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        taskId: effect.taskId,
        effectKind: effect.effectKind,
        payload: effect.payload,
        runtimeId: effect.runtimeId,
        agentId: effect.agentId,
        executionGeneration: effect.executionGeneration,
        spawnIncarnationId: effect.spawnIncarnationId,
        turnEpoch: effect.turnEpoch,
        originKey: effect.originKey,
        originCycle: effect.originCycle,
        target: effect.target,
      }),
    )
    .digest("hex");
}

export function effectDispatchWitness(
  effect: TaskEffectRow,
): z.infer<typeof effectDispatchWitnessSchema> {
  return { effectId: effect.id, leaseToken: effect.leaseToken ?? "", identity: identity(effect) };
}

/** The final policy transaction rechecks the lease after locking its domain owners. */
export async function loadDispatchEffect(
  db: AppDb,
  witness: z.infer<typeof effectDispatchWitnessSchema>,
): Promise<TaskEffectRow> {
  const [effect] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, witness.effectId),
        eq(taskEffects.state, "leased"),
        eq(taskEffects.leaseToken, witness.leaseToken),
      ),
    )
    .limit(1);
  return assertDispatchEffect(effect, witness);
}

export function assertDispatchEffect(
  effect: TaskEffectRow | undefined,
  witness: z.infer<typeof effectDispatchWitnessSchema>,
) {
  if (
    !effect ||
    effect.id !== witness.effectId ||
    effect.state !== "leased" ||
    effect.leaseToken !== witness.leaseToken ||
    identity(effect) !== witness.identity
  )
    throw new CommandNotDispatchedError("Runtime effect dispatch owner changed");
  return effect;
}
