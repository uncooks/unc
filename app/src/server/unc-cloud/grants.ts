import { and, eq } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import { getDb, type AppDb } from "@/server/db/client";
import { credentialAccounts } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { dialOutAllowed } from "./access";
import type { CloudGrantRef, VerifiedCloudGrant } from "./callback-context";
import {
  assertUncCloudClientEnabled,
  uncCloudBasicAuthorization,
  uncCloudClientFetch,
} from "./client-fetch";
import { readCloudCredential, type CloudCredential, UNC_CLOUD_PROVIDER } from "./credential";
import { invalidClientErrorSchema, revokeTokenRequestSchema, UNC_CLOUD_PATHS } from "./protocol";
import { markRegistrationInvalid } from "./registration";
import {
  decryptUncCloudSettingSecret,
  lockUncCloudSettingsForShare,
  uncCloudRegistrationBundle,
  type UncCloudRegistrationBundle,
} from "./settings";

export interface UncCloudGrantOptions {
  db?: AppDb;
  now?: Date;
  transport?: NonNullable<Parameters<typeof uncCloudClientFetch>[3]>["transport"];
}

export class UncCloudInvalidClientError extends Error {
  constructor(readonly clientId: string) {
    super("unc cloud registration is invalid");
    this.name = "UncCloudInvalidClientError";
  }
}

/** @public A retryable cloud operation that preserves the existing link. */
export class UncCloudUnavailableError extends Error {
  constructor() {
    super("Couldn't reach unc cloud, try again");
    this.name = "UncCloudUnavailableError";
  }
}

export async function cloudResponseJson(response: Response): Promise<JsonValue> {
  try {
    return (await response.json()) as JsonValue;
  } catch {
    return null;
  }
}

export function cloudClientAuthorization(bundle: UncCloudRegistrationBundle): string {
  return uncCloudBasicAuthorization(
    bundle.client_id,
    decryptUncCloudSettingSecret("client_secret_enc", bundle.client_secret_enc),
  );
}

export function isUsableCloudRegistration(
  bundle: UncCloudRegistrationBundle | null,
): bundle is UncCloudRegistrationBundle {
  return bundle?.registration_state === "active" && !bundle.registration_invalid_reason;
}

export async function markCloudCredentialReauth(tx: Tx, rowId: string, now: Date) {
  await tx
    .update(credentialAccounts)
    .set({ cloudReauthRequiredAt: now, updatedAt: now })
    .where(eq(credentialAccounts.id, rowId));
}

/** The caller holds the settings FOR SHARE and credential FOR UPDATE locks. */
export async function ackLocked(
  tx: Tx,
  bundle: UncCloudRegistrationBundle,
  row: CloudCredential,
  gid: string,
  options: UncCloudGrantOptions,
): Promise<"acked" | "reauth" | "skipped"> {
  assertUncCloudClientEnabled();
  if (row.cloudClientId !== bundle.client_id || row.cloudGrantId !== gid) return "skipped";
  const response = await uncCloudClientFetch(
    "account",
    UNC_CLOUD_PATHS.ack(gid),
    {
      method: "POST",
      headers: { Authorization: cloudClientAuthorization(bundle) },
    },
    options,
  );
  const at = options.now ?? new Date();
  if (
    response.status === 401 &&
    invalidClientErrorSchema.safeParse(await cloudResponseJson(response)).success
  )
    throw new UncCloudInvalidClientError(bundle.client_id);
  await response.body?.cancel();
  if (response.status === 200) {
    await tx
      .update(credentialAccounts)
      .set({ cloudGrantAcked: true, updatedAt: at })
      .where(eq(credentialAccounts.id, row.id));
    return "acked" as const;
  }
  if (response.status === 409 || response.status === 410 || response.status === 404) {
    await markCloudCredentialReauth(tx, row.id, at);
    return "reauth" as const;
  }
  throw new UncCloudUnavailableError();
}

/** The same client cannot revoke a successor's grant by accidentally reusing its locked token. */
export async function revokeCloudRefreshToken(
  bundle: UncCloudRegistrationBundle,
  token: string,
  options: UncCloudGrantOptions,
): Promise<void> {
  const form = revokeTokenRequestSchema.parse({ token, token_type_hint: "refresh_token" });
  try {
    const response = await uncCloudClientFetch(
      "account",
      UNC_CLOUD_PATHS.revoke,
      {
        method: "POST",
        headers: {
          Authorization: cloudClientAuthorization(bundle),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(form),
      },
      options,
    );
    await response.body?.cancel();
    if (response.status === 200) return;
  } catch {
    // No request/response details are safe to expose to the caller.
  }
  throw new UncCloudUnavailableError();
}

interface AckTarget extends CloudGrantRef {
  refreshToken?: string;
}

/** @public Ack exactly the committed grant under its settings and credential locks. */
export async function ackCloudGrant(
  grant: AckTarget,
  options: UncCloudGrantOptions = {},
): Promise<"acked" | "reauth" | "skipped"> {
  assertUncCloudClientEnabled();
  const db = options.db ?? getDb();
  try {
    return await db.transaction(async (tx) => {
      const bundle = uncCloudRegistrationBundle(await lockUncCloudSettingsForShare(tx));
      if (!isUsableCloudRegistration(bundle) || bundle.client_id !== grant.clientId)
        return "skipped" as const;
      const row = await readCloudCredential(tx, grant.userId, true);
      if (row?.cloudClientId !== grant.clientId) return "skipped" as const;
      if (row.cloudGrantId !== grant.gid) {
        if (grant.refreshToken) await revokeCloudRefreshToken(bundle, grant.refreshToken, options);
        return "skipped" as const;
      }
      if (row.cloudReauthRequiredAt) return "reauth" as const;
      if (row.cloudGrantAcked) return "acked" as const;
      return ackLocked(tx, bundle, row, grant.gid, options);
    });
  } catch (error) {
    if (error instanceof UncCloudInvalidClientError)
      await markRegistrationInvalid(db, error.clientId, "invalid_client");
    throw error;
  }
}

/** A refused callback may clean up only its own issued, uncommitted grant. */
export async function revokeUncommittedCloudGrant(grant: VerifiedCloudGrant, db = getDb()) {
  assertUncCloudClientEnabled();
  if (!dialOutAllowed("account")) return;
  await db.transaction(async (tx) => {
    const bundle = uncCloudRegistrationBundle(await lockUncCloudSettingsForShare(tx));
    if (!isUsableCloudRegistration(bundle) || bundle.client_id !== grant.clientId) return;
    const [row] = await tx
      .select({
        client: credentialAccounts.cloudClientId,
        gid: credentialAccounts.cloudGrantId,
      })
      .from(credentialAccounts)
      .where(
        and(
          eq(credentialAccounts.providerId, UNC_CLOUD_PROVIDER),
          eq(credentialAccounts.accountId, grant.claims.sub),
        ),
      )
      .for("update");
    if (row?.client === grant.clientId && row.gid === grant.gid) return;
    await revokeCloudRefreshToken(bundle, grant.token.refresh_token, {});
  });
}
