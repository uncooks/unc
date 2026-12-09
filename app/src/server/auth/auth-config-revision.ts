import { eq, inArray, sql } from "drizzle-orm";
import { authConfigSettingSchema, type InstanceSettingValue } from "@/server/db/json-types";
import { parseUncCloudSettingsTolerant } from "@/server/unc-cloud/settings";
import { instanceSettings } from "@/server/db/schema";
import { privateForgeHostsFromValue } from "@/server/network/private-forge-host-settings";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

function revisionFromRow(row: { value: InstanceSettingValue } | undefined): number {
  return row ? authConfigSettingSchema.parse(row.value).revision : 0;
}

export async function readAuthConfigRevision(db: AppDbOrTx): Promise<number> {
  const [row] = await db
    .select({ value: instanceSettings.value })
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "auth_config"))
    .limit(1);
  return revisionFromRow(row);
}

/** Read the revision and instance provider settings together during the auth rebuild. */
export async function readAuthConfigSnapshot(db: AppDbOrTx, includeCloud: boolean) {
  const rows = await db
    .select({ key: instanceSettings.key, value: instanceSettings.value })
    .from(instanceSettings)
    .where(
      inArray(
        instanceSettings.key,
        includeCloud
          ? ["auth_config", "private_forge_hosts", "unc_cloud"]
          : ["auth_config", "private_forge_hosts"],
      ),
    );
  return {
    revision: revisionFromRow(rows.find((row) => row.key === "auth_config")),
    privateForgeHosts: privateForgeHostsFromValue(
      rows.find((row) => row.key === "private_forge_hosts")?.value,
    ).rules,
    cloud: includeCloud
      ? parseUncCloudSettingsTolerant(rows.find((row) => row.key === "unc_cloud")?.value).settings
      : null,
  };
}

/** The caller commits the provider change and this increment together. */
export async function bumpAuthConfigRevision(tx: AppDbOrTx): Promise<void> {
  await tx
    .insert(instanceSettings)
    .values({ key: "auth_config", value: { revision: 1 } })
    .onConflictDoUpdate({
      target: instanceSettings.key,
      set: {
        value: sql`jsonb_build_object('revision', (${instanceSettings.value}->>'revision')::bigint + 1)`,
        updatedAt: new Date(),
      },
    });
}
