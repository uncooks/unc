import { integrationSubjects } from "@/server/db/schema";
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

/** Semantic state application and this reservation must commit in the same transaction. */
export async function reserveStateFactSubject(
  tx: Tx,
  input: ConnectionIdentity & { subjectKey: string; deliveryId: string },
): Promise<boolean> {
  await lockIntegrationSubject(tx, input);
  const [reserved] = await tx
    .insert(integrationSubjects)
    .values({
      accountId: input.accountId,
      provider: input.provider,
      connectionKey: input.connectionKey,
      subjectKey: input.subjectKey,
      canonicalDeliveryId: input.deliveryId,
      reopenAuthority: false,
      handoff: "routed",
    })
    .onConflictDoNothing()
    .returning();
  return reserved !== undefined;
}

/** Project-owned state subjects arbitrate across credential routes. */
export const projectStateSubjectConnectionKey = (projectId: string) => `project:${projectId}`;
