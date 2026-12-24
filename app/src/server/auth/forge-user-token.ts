import { and, eq } from "drizzle-orm";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets";
import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { credentialAccounts } from "@/server/db/schema";
import {
  ForgeOAuthTokenError,
  getForgeTokenMinter,
  type ForgeOAuthProvider,
  type ForgeTokenMinter,
} from "@/server/git/forge-token-minter";
import { encodeForgeScope } from "./forge-oauth-endpoints";

export class ForgeLinkMissingError extends Error {
  readonly errorClass = "unauthorized";
  constructor() {
    super("Forge account is not linked");
    this.name = "ForgeLinkMissingError";
  }
}
export class ForgeLinkNeedsReauthError extends Error {
  readonly errorClass = "unauthorized";
  constructor() {
    super("Forge account needs to be linked again");
    this.name = "ForgeLinkNeedsReauthError";
  }
}

export interface ForgeUserAccessTokenOptions {
  /** Milliseconds. Zero by default. */
  minRemaining?: number;
  minter?: ForgeTokenMinter;
  now?: () => number;
}

/** Refresh tokens can be single-use. Keep the read, HTTP exchange and write under one row lock. */
export async function getForgeUserAccessToken(
  db: AppDbOrTx,
  userId: string,
  providerId: ForgeOAuthProvider,
  options: ForgeUserAccessTokenOptions = {},
): Promise<string> {
  const minRemaining = options.minRemaining ?? 0;
  if (!Number.isSafeInteger(minRemaining) || minRemaining < 0)
    throw new Error("Invalid forge token lifetime requirement");
  const minter = options.minter ?? getForgeTokenMinter();
  // Reuse the caller connection for configuration, including inside an outer transaction.
  const client = await minter.resolveOAuthClient(providerId, db);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(credentialAccounts)
      .where(
        and(eq(credentialAccounts.userId, userId), eq(credentialAccounts.providerId, providerId)),
      )
      .limit(1)
      .for("update");
    if (!row) throw new ForgeLinkMissingError();
    // Another client's tokens cannot be refreshed here and reach only that client's grants.
    if (row.oauthClientId !== null && row.oauthClientId !== client.clientId)
      throw new ForgeLinkNeedsReauthError();
    const now = (options.now ?? Date.now)();
    // A link without a recorded issuer proves the configured client by refreshing.
    if (
      row.oauthClientId === client.clientId &&
      row.accessToken !== null &&
      (row.accessTokenExpiresAt === null || row.accessTokenExpiresAt.getTime() > now + minRemaining)
    )
      return decryptAppSecret(
        credentialAccountTokenRef("access_token_ciphertext", row),
        row.accessToken,
      );
    if (
      row.refreshToken === null ||
      (row.refreshTokenExpiresAt !== null && row.refreshTokenExpiresAt.getTime() <= now)
    )
      throw new ForgeLinkNeedsReauthError();
    let token;
    try {
      token = await minter.refreshOAuthToken({
        client,
        refreshToken: decryptAppSecret(
          credentialAccountTokenRef("refresh_token_ciphertext", row),
          row.refreshToken,
        ),
      });
    } catch (error) {
      if (error instanceof ForgeOAuthTokenError && error.reauthRequired)
        throw new ForgeLinkNeedsReauthError();
      throw error;
    }
    const [updated] = await tx
      .update(credentialAccounts)
      .set({
        accessToken: encryptAppSecret(
          credentialAccountTokenRef("access_token_ciphertext", row),
          token.accessToken,
        ),
        refreshToken:
          token.refreshToken === null
            ? row.refreshToken
            : encryptAppSecret(
                credentialAccountTokenRef("refresh_token_ciphertext", row),
                token.refreshToken,
              ),
        accessTokenExpiresAt: token.accessTokenExpiresAt ?? row.accessTokenExpiresAt,
        refreshTokenExpiresAt: token.refreshTokenExpiresAt ?? row.refreshTokenExpiresAt,
        scope: token.scope === null ? row.scope : encodeForgeScope(token.scope),
        oauthClientId: client.clientId,
        updatedAt: new Date(now),
      })
      .where(eq(credentialAccounts.id, row.id))
      .returning();
    if (!updated) throw new ForgeLinkMissingError();
    return token.accessToken;
  });
}
