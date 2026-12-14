import { and, eq, sql } from "drizzle-orm";
import { integrationProviderHealth } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import type { OutboxRow } from "../routing/registry";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { publishNoticesToConnectedMembers } from "@/server/engine/user-signals";

/** Invoke only after the settlement token and live lease have been accepted. */
export async function recordProviderHealth(
  tx: Tx,
  op: Pick<OutboxRow, "accountId"> & { destination: Pick<OutboxRow["destination"], "provider"> },
  outcome: "success" | "failure",
): Promise<void> {
  const provider = op.destination.provider;
  const key = { accountId: op.accountId, provider };
  await tx.insert(integrationProviderHealth).values(key).onConflictDoNothing();
  const [previous] = await tx
    .select()
    .from(integrationProviderHealth)
    .where(
      and(
        eq(integrationProviderHealth.accountId, op.accountId),
        eq(integrationProviderHealth.provider, provider),
      ),
    )
    .for("update");
  const failed = outcome === "failure";
  const [current] = await tx
    .insert(integrationProviderHealth)
    .values({
      ...key,
      consecutiveFailures: failed ? 1 : 0,
      episodeStartedAt: failed ? dbNow() : null,
      lastFailureAt: failed ? dbNow() : null,
      lastSuccessAt: failed ? null : dbNow(),
    })
    .onConflictDoUpdate({
      target: [integrationProviderHealth.accountId, integrationProviderHealth.provider],
      set: failed
        ? {
            consecutiveFailures: sql`${integrationProviderHealth.consecutiveFailures} + 1`,
            episodeStartedAt: sql`coalesce(${integrationProviderHealth.episodeStartedAt}, ${dbNow()})`,
            lastFailureAt: dbNow(),
          }
        : { consecutiveFailures: 0, episodeStartedAt: null, lastSuccessAt: dbNow() },
    })
    .returning();
  if (
    (current?.consecutiveFailures === 3 && previous?.consecutiveFailures === 2) ||
    (!failed && (previous?.consecutiveFailures ?? 0) >= 3)
  ) {
    collectPostcommitPublication(tx, `provider-health:${op.accountId}:${provider}`, (db) =>
      publishNoticesToConnectedMembers(db, op.accountId),
    );
  }
}
