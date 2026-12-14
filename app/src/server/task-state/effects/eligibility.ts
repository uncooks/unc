import { sql, type SQL } from "drizzle-orm";
import { taskEffects } from "@/server/db/schema";

/** NULL means the effect has exhausted its retry episode. */
export const effectiveEffectDueSql = (): SQL => sql`CASE
  WHEN ${taskEffects.retryGaveUpAt} IS NOT NULL THEN NULL::timestamptz
  ELSE greatest(${taskEffects.availableAt}, ${taskEffects.retryNotBefore}) END`;
