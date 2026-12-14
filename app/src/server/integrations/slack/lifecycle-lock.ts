import type { SlackHousekeepingLease } from "./due-work/housekeeping-lease";
import { and, eq, isNotNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectIntegrations, type IntegrationDisabledReason } from "@/server/db/schema";

export interface SlackLifecycleFence {
  integrationId: string;
  bindingRevision: number;
  disabledReason: IntegrationDisabledReason;
  teardownLease?: SlackHousekeepingLease;
}

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/**
 * Validate a disabled binding fence while locking the integration row.
 *
 * Callers must invoke this inside the SAME transaction as their ref/task
 * mutation. Credential rotation updates the integration row, so PostgreSQL
 * serializes it after this transaction instead of allowing it to commit in the
 * gap between an ordinary revision read and the provider-owned mutation.
 */
export async function lockSlackLifecycleFence(
  tx: Tx,
  fence: SlackLifecycleFence,
): Promise<boolean> {
  const [owned] = await tx
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.id, fence.integrationId),
        eq(projectIntegrations.bindingRevision, fence.bindingRevision),
        eq(projectIntegrations.disabledReason, fence.disabledReason),
        isNotNull(projectIntegrations.disabledAt),
      ),
    )
    .limit(1)
    .for("update");
  if (owned) await fence.teardownLease?.assert(tx);
  return owned !== undefined;
}
