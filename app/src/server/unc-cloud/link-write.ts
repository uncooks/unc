import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { APIError } from "better-auth/api";
import { credentialAccounts } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  readVerifiedCloudGrant,
  recordCloudRefusal,
  recordCommittedCloudGrant,
  type CloudCallbackError,
} from "./callback-context";
import { assertUncCloudClientEnabled } from "./client-fetch";
import {
  encryptCloudCredentialToken,
  normalizeCloudScopes,
  readCloudCredential,
  UNC_CLOUD_PROVIDER,
} from "./credential";
import { UNC_CLOUD_PATHS } from "./protocol";
import { lockUncCloudSettingsForShare } from "./settings";

type AdapterWrite =
  | { kind: "create"; userId?: string; accountId?: string }
  | { kind: "update"; id?: string };

function refuse(code: CloudCallbackError): never {
  recordCloudRefusal(code);
  // A Better Auth APIError keeps the validated callback's cleanup headers available.
  throw APIError.from("FORBIDDEN", { code, message: code });
}

export async function writeUncCloudLink(db: AppDbOrTx, write: AdapterWrite) {
  assertUncCloudClientEnabled();
  const grant = readVerifiedCloudGrant();
  if (!grant || !("$client" in db)) refuse("cloud_link_failed");
  const { userId, clientId, gid, claims, token, expiresAt, redirectUri } = grant;
  if (write.kind === "create" && (write.userId !== userId || write.accountId !== claims.sub))
    refuse("cloud_link_failed");

  const result = await db.transaction(async (tx) => {
    const settings = await lockUncCloudSettingsForShare(tx);
    if (
      settings?.registration_state !== "active" ||
      settings.registration_invalid_reason ||
      settings.client_id !== clientId ||
      settings.pending_url ||
      !settings.registered_url ||
      `${settings.registered_url}${UNC_CLOUD_PATHS.callback}` !== redirectUri
    )
      refuse("cloud_registration_changed");

    const identity = { userId, accountId: claims.sub, providerId: UNC_CLOUD_PROVIDER };
    const scopes = normalizeCloudScopes(token.scope);
    const at = new Date();
    const patch = {
      accessToken: encryptCloudCredentialToken("accessToken", identity, token.access_token),
      refreshToken: encryptCloudCredentialToken("refreshToken", identity, token.refresh_token),
      idToken: encryptCloudCredentialToken("idToken", identity, token.id_token),
      accessTokenExpiresAt: expiresAt,
      refreshTokenExpiresAt: null,
      scope: scopes.join(","),
      cloudOrgId: claims.unc_org,
      cloudOrgSlug: claims.unc_org_slug,
      cloudScopes: scopes,
      cloudClientId: clientId,
      cloudSub: claims.sub,
      cloudGrantId: gid,
      cloudGrantGen: claims.gen,
      cloudGrantAcked: false,
      cloudReauthRequiredAt: null,
      updatedAt: at,
    };

    let existing = await readCloudCredential(tx, userId, true);
    if (write.kind === "update" && (!existing || existing.id !== write.id))
      refuse("cloud_registration_changed");
    if (!existing) {
      // Targetless conflict handling covers both the user/provider and provider/subject indexes.
      const [inserted] = await tx
        .insert(credentialAccounts)
        .values({
          ...identity,
          ...patch,
          id: randomUUID(),
          createdAt: at,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted) return inserted;
      existing = await readCloudCredential(tx, userId, true);
      if (!existing) refuse("cloud_account_in_use");
    }
    if (existing.cloudSub !== claims.sub || existing.accountId !== claims.sub)
      refuse("cloud_unlink_first");
    if (existing.cloudClientId !== clientId) refuse("cloud_registration_changed");
    if (existing.cloudGrantGen !== null && claims.gen <= existing.cloudGrantGen)
      refuse("cloud_newer_link");
    const [updated] = await tx
      .update(credentialAccounts)
      .set(patch)
      .where(eq(credentialAccounts.id, existing.id))
      .returning();
    if (!updated) refuse("cloud_registration_changed");
    return updated;
  });

  recordCommittedCloudGrant({ userId, clientId, gid, gen: claims.gen });
  // Return Better Auth's account shape, without the app-owned cloud fields or ciphertexts.
  return {
    id: result.id,
    userId,
    providerId: UNC_CLOUD_PROVIDER,
    accountId: claims.sub,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    idToken: token.id_token,
    accessTokenExpiresAt: result.accessTokenExpiresAt,
    refreshTokenExpiresAt: null,
    scope: result.scope,
    password: result.password,
    createdAt: result.createdAt,
    updatedAt: result.updatedAt,
  };
}
