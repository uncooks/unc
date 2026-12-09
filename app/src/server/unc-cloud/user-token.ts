import { eq } from "drizzle-orm";
import { getDb, type AppDb } from "@/server/db/client";
import { credentialAccounts } from "@/server/db/schema";
import { dialOutAllowed, dialOutDecision } from "./access";
import { DialOutDeniedError } from "./fetch";
import { assertUncCloudClientEnabled, uncCloudClientFetch } from "./client-fetch";
import {
  decryptCloudCredentialToken,
  encryptCloudCredentialToken,
  normalizeCloudScopes,
  readCloudCredential,
} from "./credential";
import {
  ackLocked,
  cloudClientAuthorization,
  cloudResponseJson,
  isUsableCloudRegistration,
  markCloudCredentialReauth,
  revokeCloudRefreshToken,
  UncCloudInvalidClientError,
  UncCloudUnavailableError,
  type UncCloudGrantOptions,
} from "./grants";
import {
  invalidClientErrorSchema,
  refreshTokenResponseSchema,
  tokenRequestSchema,
  UNC_CLOUD_PATHS,
} from "./protocol";
import { markRegistrationInvalid } from "./registration";
import {
  lockUncCloudSettingsForShare,
  readUncCloudSettings,
  uncCloudRegistrationBundle,
} from "./settings";

/** @public The user has no link for this instance registration. */
export class UncCloudLinkMissingError extends Error {
  constructor() {
    super("unc cloud account is not linked");
    this.name = "UncCloudLinkMissingError";
  }
}

/** @public The user needs to reconnect before any further token use. */
export class UncCloudReauthRequiredError extends Error {
  constructor() {
    super("Reconnect unc cloud");
    this.name = "UncCloudReauthRequiredError";
  }
}

/** The operation requires a scope missing from the linked grant. */
export class UncCloudScopeMissingError extends Error {
  constructor() {
    super("unc cloud grant lacks the required scope");
    this.name = "UncCloudScopeMissingError";
  }
}

type Options = Omit<UncCloudGrantOptions, "db"> & { requiredScope?: string };
const ACCESS_MINIMUM_MS = 60_000;

/** @public Retrieve or refresh a token with durable ack/reauth settlement; takes a root DB only. */
export async function getUncCloudAccessToken(
  userId: string,
  db?: AppDb,
  options: Options = {},
): Promise<string> {
  assertUncCloudClientEnabled();
  const decision = dialOutDecision("account");
  if (!decision.allowed) throw new DialOutDeniedError("account", decision.reason);
  const database = db ?? getDb();
  const initial = uncCloudRegistrationBundle(await readUncCloudSettings(database));
  if (!isUsableCloudRegistration(initial)) throw new UncCloudLinkMissingError();

  const hasScope = (scopes: readonly string[] | null) =>
    options.requiredScope === undefined || scopes?.includes(options.requiredScope) === true;
  const scopeMissing = { state: "scope_missing" } as const;
  let result;
  try {
    result = await database.transaction(async (tx) => {
      const bundle = uncCloudRegistrationBundle(await lockUncCloudSettingsForShare(tx));
      if (!isUsableCloudRegistration(bundle) || bundle.client_id !== initial.client_id)
        throw new UncCloudLinkMissingError();
      const row = await readCloudCredential(tx, userId, true);
      if (!row || row.cloudClientId !== bundle.client_id) throw new UncCloudLinkMissingError();
      const at = options.now ?? new Date();
      const reauth = { state: "reauth" } as const;
      if (row.cloudReauthRequiredAt) return reauth;
      if (!row.cloudGrantId) throw new UncCloudLinkMissingError();
      if (!hasScope(row.cloudScopes)) return scopeMissing;
      if (!row.cloudGrantAcked) {
        const ack = await ackLocked(tx, bundle, row, row.cloudGrantId, options);
        if (ack === "reauth") return reauth;
        if (ack !== "acked") throw new UncCloudLinkMissingError();
      }

      const accessToken = decryptCloudCredentialToken("accessToken", row);
      if (
        accessToken &&
        row.accessTokenExpiresAt &&
        row.accessTokenExpiresAt.getTime() > at.getTime() + ACCESS_MINIMUM_MS
      )
        return { state: "ready", accessToken } as const;

      const refreshToken = decryptCloudCredentialToken("refreshToken", row);
      if (!refreshToken) {
        await markCloudCredentialReauth(tx, row.id, at);
        return reauth;
      }
      const body = tokenRequestSchema.parse({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      });
      const response = await uncCloudClientFetch(
        "account",
        UNC_CLOUD_PATHS.token,
        {
          method: "POST",
          headers: {
            Authorization: cloudClientAuthorization(bundle),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(body),
        },
        options,
      );
      const data = await cloudResponseJson(response);
      if (response.status === 401 && invalidClientErrorSchema.safeParse(data).success)
        throw new UncCloudInvalidClientError(bundle.client_id);
      if (
        response.status === 400 &&
        typeof data === "object" &&
        data !== null &&
        !Array.isArray(data) &&
        data.error === "invalid_grant"
      ) {
        await markCloudCredentialReauth(tx, row.id, at);
        return reauth;
      }
      const refreshed = refreshTokenResponseSchema.safeParse(data);
      if (response.status !== 200 || !refreshed.success) throw new UncCloudUnavailableError();
      const token = refreshed.data;
      const expiresAt = new Date((options.now ?? new Date()).getTime() + token.expires_in * 1_000);
      if (!Number.isFinite(expiresAt.getTime())) throw new UncCloudUnavailableError();
      const scopes = token.scope === undefined ? undefined : normalizeCloudScopes(token.scope);
      await tx
        .update(credentialAccounts)
        .set({
          accessToken: encryptCloudCredentialToken("accessToken", row, token.access_token),
          accessTokenExpiresAt: expiresAt,
          ...(token.refresh_token === undefined
            ? {}
            : {
                refreshToken: encryptCloudCredentialToken("refreshToken", row, token.refresh_token),
              }),
          ...(scopes === undefined ? {} : { cloudScopes: scopes, scope: scopes.join(",") }),
          updatedAt: at,
        })
        .where(eq(credentialAccounts.id, row.id));
      // Commit token and scope rotation before reporting the operation's scope refusal.
      if (!hasScope(scopes ?? row.cloudScopes)) return scopeMissing;
      return { state: "ready", accessToken: token.access_token } as const;
    });
  } catch (error) {
    if (error instanceof UncCloudInvalidClientError) {
      await markRegistrationInvalid(database, error.clientId, "invalid_client");
      throw new UncCloudLinkMissingError();
    }
    if (error instanceof UncCloudLinkMissingError || error instanceof DialOutDeniedError)
      throw error;
    throw new UncCloudUnavailableError();
  }
  if (result.state === "reauth") throw new UncCloudReauthRequiredError();
  if (result.state === "scope_missing") throw new UncCloudScopeMissingError();
  return result.accessToken;
}

/** @public Keep the exact link on a transient revoke failure; denied/stale links delete locally. */
export async function unlinkUncCloud(
  userId: string,
  db?: AppDb,
  options: Options = {},
): Promise<void> {
  assertUncCloudClientEnabled();
  const database = db ?? getDb();
  await database.transaction(async (tx) => {
    const bundle = uncCloudRegistrationBundle(await lockUncCloudSettingsForShare(tx));
    const row = await readCloudCredential(tx, userId, true);
    if (!row) return;
    if (
      dialOutAllowed("account") &&
      isUsableCloudRegistration(bundle) &&
      row.cloudClientId === bundle.client_id
    ) {
      const refreshToken = decryptCloudCredentialToken("refreshToken", row);
      if (refreshToken) await revokeCloudRefreshToken(bundle, refreshToken, options);
    }
    await tx.delete(credentialAccounts).where(eq(credentialAccounts.id, row.id));
  });
}
