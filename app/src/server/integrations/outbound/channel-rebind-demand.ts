import { asc, eq, sql } from "drizzle-orm";
import {
  accountIntegrations,
  integrationChannelRebinds,
  projectIntegrations,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";

export interface ChannelRebindDisableMarkers {
  /** The caller disabled this exact binding and holds its post-bump authority. */
  disableBinding?: boolean;
  /** The caller disabled the installation and holds its post-bump authority. */
  disableAccess?: boolean;
}

/** Pure leaf demand; callers retain their installation/binding authority locks. */
export async function requestBindingChannelRebind(
  tx: Tx,
  bindingId: string,
  options: Readonly<ChannelRebindDisableMarkers> = {},
): Promise<void> {
  const [current] = await tx
    .select({ binding: projectIntegrations, installation: accountIntegrations })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
    )
    .where(eq(projectIntegrations.id, bindingId));
  if (!current) return;
  const { binding, installation } = current;
  const disableBindingRevFloor = options.disableBinding ? binding.bindingRevision : null;
  const disableAccessRevFloor = options.disableAccess ? installation.accessRevision : null;
  await tx
    .insert(integrationChannelRebinds)
    .values({
      bindingId,
      accountId: binding.accountId,
      projectId: binding.projectId,
      provider: installation.provider,
      connectionKey: installation.id,
      bindingRevision: binding.bindingRevision,
      accessRevision: installation.accessRevision,
      disableBindingRevFloor,
      disableAccessRevFloor,
    })
    .onConflictDoUpdate({
      target: integrationChannelRebinds.bindingId,
      setWhere: sql`${integrationChannelRebinds.bindingRevision} < ${binding.bindingRevision}
      OR ${integrationChannelRebinds.accessRevision} < ${installation.accessRevision}
      OR (${disableBindingRevFloor}::integer IS NOT NULL AND (${integrationChannelRebinds.disableBindingRevFloor} IS NULL OR ${integrationChannelRebinds.disableBindingRevFloor} < ${disableBindingRevFloor}::integer))
      OR (${disableAccessRevFloor}::integer IS NOT NULL AND (${integrationChannelRebinds.disableAccessRevFloor} IS NULL OR ${integrationChannelRebinds.disableAccessRevFloor} < ${disableAccessRevFloor}::integer))`,
      set: {
        bindingRevision: sql`greatest(${integrationChannelRebinds.bindingRevision}, ${binding.bindingRevision})`,
        accessRevision: sql`greatest(${integrationChannelRebinds.accessRevision}, ${installation.accessRevision})`,
        disableBindingRevFloor: sql`greatest(${integrationChannelRebinds.disableBindingRevFloor}, ${disableBindingRevFloor}::integer)`,
        disableAccessRevFloor: sql`greatest(${integrationChannelRebinds.disableAccessRevFloor}, ${disableAccessRevFloor}::integer)`,
        updatedAt: dbNow(),
      },
    });
}

/** Parent access changes repair every binding; parent disables invalidate every sibling's old authority. */
export async function requestInstallationChannelRebind(
  tx: Tx,
  installationId: string,
  options: Readonly<Pick<ChannelRebindDisableMarkers, "disableAccess">> = {},
): Promise<void> {
  const bindings = await tx
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(eq(projectIntegrations.accountIntegrationId, installationId))
    .orderBy(asc(projectIntegrations.id));
  for (const binding of bindings) await requestBindingChannelRebind(tx, binding.id, options);
}
