import { sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { scopedKey, type ConnectionIdentity } from "./registry";

/** Lock order: task → delivery → routing keys → subject → pending-input owner. */
export async function lockIntegrationSubject(
  tx: Tx,
  input: ConnectionIdentity & { subjectKey: string },
): Promise<void> {
  const key = scopedKey(input, "subject", input.subjectKey);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Project-owned state subjects arbitrate across credential routes. */
export const projectStateSubjectConnectionKey = (projectId: string) => `project:${projectId}`;
