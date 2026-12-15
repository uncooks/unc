import { or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { agents } from "./schema";

/** Reset the observation in the same write as a direct process owner change. */
export function clearResourceUsageOnProcessChange(
  changes: Pick<
    PgUpdateSetSource<typeof agents>,
    "pid" | "executionGeneration" | "turnIncarnationId"
  >,
) {
  const different = or(
    ...(["pid", "executionGeneration", "turnIncarnationId"] as const).flatMap((key) =>
      changes[key] === undefined ? [] : [sql`${agents[key]} IS DISTINCT FROM ${changes[key]}`],
    ),
  );
  return different
    ? { resourceUsage: sql`CASE WHEN ${different} THEN NULL ELSE ${agents.resourceUsage} END` }
    : {};
}
