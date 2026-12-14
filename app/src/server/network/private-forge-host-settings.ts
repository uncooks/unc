import { eq } from "drizzle-orm";
import { z } from "zod";
import { privateForgeHostsSettingSchema, type InstanceSettingValue } from "@/server/db/json-types";
import { instanceSettings } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { assertValidPrivateForgeHosts, type PrivateForgeHosts } from "./private-forge-host-rules";

function validPrivateForgeHosts({ rules }: { rules: PrivateForgeHosts }): boolean {
  try {
    assertValidPrivateForgeHosts(rules);
    return true;
  } catch {
    return false;
  }
}
const INVALID_PRIVATE_FORGE_HOSTS = "Use unique, exact lowercase hostnames and valid CIDRs";

/** Persisted values: no size bounds, so a stored setting always keeps parsing. */
export const validatedPrivateForgeHostsSettingSchema = privateForgeHostsSettingSchema.refine(
  validPrivateForgeHosts,
  INVALID_PRIVATE_FORGE_HOSTS,
);

const MAX_PRIVATE_FORGE_HOST_RULES = 100;
const MAX_PRIVATE_FORGE_HOST_CIDRS = 32;

/** A submitted setting: the persisted shape with size bounds. */
export const privateForgeHostsInputSchema = z
  .object({
    rules: z
      .array(
        z
          .object({
            hostname: z.string(),
            cidrs: z.array(z.string()).max(MAX_PRIVATE_FORGE_HOST_CIDRS),
          })
          .strict(),
      )
      .max(MAX_PRIVATE_FORGE_HOST_RULES),
  })
  .strict()
  .refine(validPrivateForgeHosts, INVALID_PRIVATE_FORGE_HOSTS);

interface PrivateForgeHostsSnapshot {
  rules: PrivateForgeHosts;
  source: "stored" | "default";
}

export async function readPrivateForgeHosts(db: AppDbOrTx): Promise<PrivateForgeHostsSnapshot> {
  const [row] = await db
    .select({ value: instanceSettings.value })
    .from(instanceSettings)
    .where(eq(instanceSettings.key, "private_forge_hosts"))
    .limit(1);
  return privateForgeHostsFromValue(row?.value);
}

export function privateForgeHostsFromValue(
  value: InstanceSettingValue | undefined,
): PrivateForgeHostsSnapshot {
  if (value !== undefined) {
    return { ...validatedPrivateForgeHostsSettingSchema.parse(value), source: "stored" };
  }
  return { rules: [], source: "default" };
}
