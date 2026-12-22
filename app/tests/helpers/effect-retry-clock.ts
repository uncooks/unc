import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskEffects } from "@/server/db/schema";
import type { ClaimEffectsOptions } from "@/server/task-state/effects/claim";

/** Advance a fixture's next execution to its persisted retry gate. */
export async function effectRetryClock(
  db: AppDb,
  options: Pick<ClaimEffectsOptions, "kinds" | "effectIds"> = {},
): Promise<Date> {
  const rows = await db
    .select({ gate: taskEffects.retryNotBefore })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.state, "pending"),
        options.kinds ? inArray(taskEffects.effectKind, [...options.kinds]) : undefined,
        options.effectIds ? inArray(taskEffects.id, [...options.effectIds]) : undefined,
      ),
    );
  return new Date(Math.max(Date.now(), ...rows.map((row) => row.gate?.getTime() ?? 0)));
}

/** Model dispatch preparation consuming most of a claim, without waiting. */
export async function shortenEffectLease(db: AppDb, id: string): Promise<void> {
  const [row] = await db
    .update(taskEffects)
    .set({ leaseExpiresAt: sql`clock_timestamp() + interval '10 seconds'` })
    .where(and(eq(taskEffects.id, id), eq(taskEffects.state, "leased")))
    .returning({ id: taskEffects.id });
  if (!row) throw new Error("Missing leased effect");
}

/** Sample after the fenced write and before acknowledging the command. */
export async function effectLeaseRemainingMs(db: AppDb, id: string): Promise<number> {
  const [row] = await db
    .select({
      remaining:
        sql<number>`extract(epoch from (${taskEffects.leaseExpiresAt} - clock_timestamp())) * 1000`.mapWith(
          Number,
        ),
    })
    .from(taskEffects)
    .where(eq(taskEffects.id, id));
  return row?.remaining ?? 0;
}
