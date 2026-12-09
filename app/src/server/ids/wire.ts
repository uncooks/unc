import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";

/**
 * Wire IDs. The name formatting and parsing live in `@/lib/wire-names` — pure
 * string work the browser also needs, and this module cannot be imported there
 * because of the one db-bound helper below. Re-exported wholesale so every
 * server call site keeps its single import.
 */
export * from "@/lib/wire-names";

/** Resolves (taskId, wireName) → agents.id. Returns null if not found. */
export async function resolveAgentByWire(
  db: AppDb,
  taskId: string,
  wireName: string,
): Promise<number | null> {
  const [row] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, wireName)));
  return row?.id ?? null;
}
