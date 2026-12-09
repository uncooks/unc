import type { JsonValue } from "@/lib/json-value";
import { and, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import { uncCloudClientEnabled } from "@/server/auth/extensions";
import type { AppDb } from "@/server/db/client";
import { instanceSettings, uncCloudSync } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { dialOutAllowed } from "./access";
import {
  assertUncCloudClientEnabled,
  uncCloudBasicAuthorization,
  uncCloudClientFetch,
} from "./client-fetch";
import {
  invalidClientErrorSchema,
  registrationRevokedErrorSchema,
  UNC_CLOUD_PATHS,
  uncCloudCapabilitiesSchema,
} from "./protocol";
import {
  maintainRegistration,
  markRegistrationInvalid,
  type UncCloudRegistrationOptions,
} from "./registration";
import {
  decryptUncCloudSettingSecret,
  lockUncCloudSettingsForUpdate,
  readUncCloudSettings,
  uncCloudRegistrationBundle,
} from "./settings";
import { seedUncCloudSync, uncCloudSyncKey } from "./sync-row";

const DAILY_REFRESH_MS = 24 * 60 * 60 * 1000;
const ON_DEMAND_INTERVAL_SECONDS = 10 * 60;
export const UNC_CLOUD_SYNC_LEASE_MS = 10 * 60 * 1000;

export function uncCloudCapabilitiesJobEnabled(): boolean {
  return uncCloudClientEnabled() && dialOutAllowed("any");
}

/** @public Schedule an asynchronous refresh, at most once per 10 minutes since the last attempt. */
export async function requestCapabilitiesRefresh(db: AppDb): Promise<boolean> {
  assertUncCloudClientEnabled();
  if (!dialOutAllowed("any")) return false;
  if (await seedUncCloudSync(db)) return true;
  const now = dbNow();
  const [scheduled] = await db
    .update(uncCloudSync)
    .set({ dueAt: now })
    .where(
      and(
        uncCloudSyncKey,
        or(
          isNull(uncCloudSync.lastAttemptAt),
          lte(
            uncCloudSync.lastAttemptAt,
            sql`${now} - make_interval(secs => ${ON_DEMAND_INTERVAL_SECONDS})`,
          ),
        ),
        // A fresh claim clears dueAt before stamping lastAttemptAt.
        or(isNull(uncCloudSync.claimToken), lte(uncCloudSync.claimExpiresAt, now)),
        or(isNull(uncCloudSync.dueAt), gt(uncCloudSync.dueAt, now)),
      ),
    )
    .returning({ id: uncCloudSync.id });
  return scheduled !== undefined;
}

function syncClaim(token: string, now?: Date) {
  return and(
    uncCloudSyncKey,
    eq(uncCloudSync.claimToken, token),
    gt(uncCloudSync.claimExpiresAt, now ?? sql`clock_timestamp()`),
  );
}

async function reserveAttempt(db: AppDb, token: string, now?: Date): Promise<boolean> {
  const [reserved] = await db
    .update(uncCloudSync)
    .set({ lastAttemptAt: now ?? dbNow() })
    .where(
      and(
        syncClaim(token, now),
        or(
          isNull(uncCloudSync.lastAttemptAt),
          lt(
            uncCloudSync.lastAttemptAt,
            sql`${uncCloudSync.claimExpiresAt}
          - make_interval(secs => ${UNC_CLOUD_SYNC_LEASE_MS / 1000})`,
          ),
        ),
      ),
    )
    .returning({ id: uncCloudSync.id });
  return reserved !== undefined;
}

type Capabilities = ReturnType<typeof uncCloudCapabilitiesSchema.parse>;

async function storeCapabilities(
  db: AppDb,
  token: string,
  capabilities: Capabilities,
  clientId: string | null,
  now?: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    assertUncCloudClientEnabled();
    const settings = await lockUncCloudSettingsForUpdate(tx);
    const bundle = uncCloudRegistrationBundle(settings);
    const activeId = bundle?.registration_state === "active" ? bundle.client_id : null;
    if (activeId !== clientId || (clientId !== null && bundle?.registration_invalid_reason)) return;
    const [claim] = await tx
      .select({
        claimExpiresAt: uncCloudSync.claimExpiresAt,
      })
      .from(uncCloudSync)
      .where(syncClaim(token, now))
      .for("update");
    if (!claim?.claimExpiresAt) return;
    const at = await dueWorkTime(tx, now);
    if (claim.claimExpiresAt <= at) return;
    const patch = {
      capabilities,
      capabilities_fetched_at: at.toISOString(),
      ...(clientId === null ? {} : { capabilities_client_id: clientId }),
    };
    await tx
      .update(instanceSettings)
      .set({
        value: sql`(${instanceSettings.value} - 'capabilities_client_id') || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: at,
      })
      .where(eq(instanceSettings.key, "unc_cloud"));
  });
}

export async function runUncCloudCapabilities(
  db: AppDb,
  claimToken: string,
  options: UncCloudRegistrationOptions & { now?: Date } = {},
): Promise<{ next: Date } | { retryable: string } | null> {
  if (!uncCloudCapabilitiesJobEnabled()) return null;
  if (!(await reserveAttempt(db, claimToken, options.now))) {
    // Adjacent claims can share a millisecond with the preceding reservation.
    // Preserve the new claim's due work for the next poll.
    const at = await dueWorkTime(db, options.now);
    return { next: new Date(at.getTime() + 1) };
  }
  if (dialOutAllowed("account")) {
    try {
      const result = await maintainRegistration(db, options);
      if (result && result.state !== "active" && result.state !== "registration_invalid")
        console.warn("[unc-cloud] registration maintenance not finished", result.state);
    } catch {
      console.warn("[unc-cloud] registration maintenance failed");
    }
  }

  try {
    const bundle = uncCloudRegistrationBundle(await readUncCloudSettings(db));
    const active = bundle?.registration_state === "active" ? bundle : null;
    const headers = new Headers();
    if (active) {
      const secret = decryptUncCloudSettingSecret("client_secret_enc", active.client_secret_enc);
      headers.set("Authorization", uncCloudBasicAuthorization(active.client_id, secret));
    }
    const response = await uncCloudClientFetch(
      "any",
      UNC_CLOUD_PATHS.capabilities,
      { headers },
      options,
    );
    const body = (await response.json()) as JsonValue;
    if (response.status !== 200) {
      if (active && response.status === 401 && invalidClientErrorSchema.safeParse(body).success)
        await markRegistrationInvalid(db, active.client_id, "invalid_client");
      if (
        active &&
        response.status === 403 &&
        registrationRevokedErrorSchema.safeParse(body).success
      )
        await markRegistrationInvalid(db, active.client_id, "revoked");
      return { retryable: "unc_cloud_capabilities_refused" };
    }
    const parsed = uncCloudCapabilitiesSchema.safeParse(body);
    if (!parsed.success) return { retryable: "unc_cloud_capabilities_invalid" };
    await storeCapabilities(db, claimToken, parsed.data, active?.client_id ?? null, options.now);
    const at = await dueWorkTime(db, options.now);
    return { next: new Date(at.getTime() + DAILY_REFRESH_MS) };
  } catch {
    return { retryable: "unc_cloud_capabilities_failed" };
  }
}
