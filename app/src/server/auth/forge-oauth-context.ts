import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import { externalMutationTransaction } from "@/server/external-failure/mutation-fence";
import { and, eq } from "drizzle-orm";
import { credentialAccounts, members, externalFailureCauses } from "@/server/db/schema";
import { bumpCredentialEpoch, clearExternalFailureCauses } from "@/server/external-failure";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { recordGithubOutcome } from "@/server/onboarding/progress";
import { resumeForgeIdentityHolds } from "@/server/integrations/forge/identity-holds";
import { UNC_CLOUD_PROVIDER } from "@/server/unc-cloud/credential";
import { AsyncLocalStorage } from "node:async_hooks";
import type { VerifiedForgeOAuth } from "./extensions";

interface ExchangeState {
  providerId: string;
  scope: string;
  clientId: string;
  forgeLogin?: string;
  forgeCreatedAt?: Date;
}
const exchanges = new AsyncLocalStorage<{
  exchange?: ExchangeState;
  credentialWritten?: boolean;
  verified?: VerifiedForgeOAuth;
}>();

/** The route and callback test helpers enter this context before invoking Better Auth. */
export function runWithForgeOAuthContext<T>(operation: () => T): T {
  return exchanges.run({}, operation);
}
export function recordForgeOAuthExchange(
  providerId: string,
  scope: string,
  clientId: string,
): void {
  const store = exchanges.getStore();
  if (!store) throw new Error("Forge OAuth request context is unavailable");
  store.exchange = { providerId, scope, clientId };
}
export function recordForgeOAuthLogin(
  providerId: string,
  forgeLogin: string,
  forgeCreatedAt?: Date,
): void {
  const exchange = exchanges.getStore()?.exchange;
  if (!exchange || exchange.providerId !== providerId)
    throw new Error("Forge OAuth request context is unavailable");
  exchange.forgeLogin = forgeLogin;
  if (providerId === "github" && forgeCreatedAt && Number.isFinite(forgeCreatedAt.getTime()))
    exchange.forgeCreatedAt = forgeCreatedAt;
}

/** Callback evidence is recorded only after validation of the provider profile. */
export function recordVerifiedForgeOAuth(evidence: VerifiedForgeOAuth): void {
  const store = exchanges.getStore();
  if (store?.exchange?.providerId !== evidence.providerId)
    throw new Error("Forge OAuth request context is unavailable");
  store.verified = Object.freeze({ ...evidence });
}

/** @public Verified callback evidence for downstream authentication plugins. */
export function readVerifiedForgeOAuth(): VerifiedForgeOAuth | undefined {
  return exchanges.getStore()?.verified;
}

/** Capture the result of the actual INSERT, before Better Auth creates its credential. */
export function recordInsertedForgeUser(userId: string): void {
  const store = exchanges.getStore();
  if (
    !store?.verified?.admitted ||
    store.verified.action !== "create-user" ||
    store.verified.userId
  )
    throw new Error("Forge OAuth user creation context is invalid");
  store.verified = Object.freeze({ ...store.verified, userId });
}

/**
 * Runs after Better Auth's relink scope merge and before the encrypted adapter writes.
 * A code exchange replaces the whole token set: Better Auth omits absent refresh and expiry
 * fields, which would otherwise keep values issued to another OAuth client.
 */
export function forgeAccountWrite<
  T extends {
    providerId?: string;
    accessToken?: string | null;
    refreshToken?: string | null;
    accessTokenExpiresAt?: Date | null;
    refreshTokenExpiresAt?: Date | null;
  },
>(data: T) {
  const exchange = exchanges.getStore()?.exchange;
  if (data.providerId === UNC_CLOUD_PROVIDER) return Promise.resolve({ data });
  if (typeof data.accessToken !== "string" || !exchange || data.providerId !== exchange.providerId)
    return Promise.resolve({ data });
  if (!exchange.forgeLogin) throw new Error("Forge profile is unavailable");
  return Promise.resolve({
    data: {
      ...data,
      refreshToken: data.refreshToken ?? null,
      accessTokenExpiresAt: data.accessTokenExpiresAt ?? null,
      refreshTokenExpiresAt: data.refreshTokenExpiresAt ?? null,
      oauthClientId: exchange.clientId,
      scope: exchange.scope,
      forgeLogin: exchange.forgeLogin,
      ...(exchange.forgeCreatedAt === undefined ? {} : { forgeCreatedAt: exchange.forgeCreatedAt }),
    },
  });
}

/** Only a committed GitHub OAuth exchange clears onboarding reauthorization. */
export async function forgeAccountCommitted(
  db: AppDbOrTx,
  data: { providerId?: string; userId?: string } | number,
) {
  // Better Auth's `updateMany` (a password reset's credential update) reports
  // a row count instead of the account; no forge link changed.
  if (
    typeof data === "number" ||
    data.providerId === UNC_CLOUD_PROVIDER ||
    data.providerId === undefined ||
    data.userId === undefined
  )
    return;
  const account = { providerId: data.providerId, userId: data.userId };
  if (exchanges.getStore()?.exchange?.providerId === account.providerId) {
    // Better Auth commits before this hook. A crash before this transaction leaves the
    // block in place until Retry or the next credential rotation.
    const discover = async (tx: AppDbOrTx) => {
      const [link] = await tx
        .select({ id: credentialAccounts.id })
        .from(credentialAccounts)
        .where(
          and(
            eq(credentialAccounts.userId, account.userId),
            eq(credentialAccounts.providerId, account.providerId),
          ),
        );
      if (!link) return null;
      const memberships = await tx
        .select({ accountId: members.organizationId })
        .from(members)
        .where(eq(members.userId, account.userId));
      const credentialKey = `user:${link.id}`;
      const causes = await tx
        .select({ accountId: externalFailureCauses.accountId })
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.credentialKey, credentialKey));
      const accounts = [
        ...new Set([
          ...memberships.map((membership) => membership.accountId),
          ...causes.flatMap((cause) => (cause.accountId ? [cause.accountId] : [])),
        ]),
      ].sort();
      return { credentialKey, accounts };
    };
    if (!("$client" in db))
      throw new Error("Committed OAuth invalidation requires a root database handle");
    await externalMutationTransaction(
      db,
      async (tx, prelockedDomains) => {
        const selected = await discover(tx);
        if (!selected) return;
        const { accounts, credentialKey } = selected;
        if (prelockedDomains && accounts.some((accountId) => !prelockedDomains.has(accountId)))
          throw new ExternalCauseBusyError();
        for (const accountId of accounts) {
          await bumpCredentialEpoch(tx, accountId, credentialKey);
          await clearExternalFailureCauses(
            tx,
            { accountId, credentialKey },
            "linked_user_reauthorization",
          );
        }
      },
      async (tx) => (await discover(tx))?.accounts ?? [],
    );
  }
  await resumeForgeIdentityHolds(db, account);
  if (account.providerId === "github" && exchanges.getStore()?.exchange?.providerId === "github") {
    await recordGithubOutcome(db, account.userId, null);
    const store = exchanges.getStore();
    if (store) store.credentialWritten = true;
  }
}

export function forgeOAuthCredentialWritten(): boolean {
  return exchanges.getStore()?.credentialWritten === true;
}
