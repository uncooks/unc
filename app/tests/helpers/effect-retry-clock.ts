import { and, eq, inArray } from "drizzle-orm";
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
