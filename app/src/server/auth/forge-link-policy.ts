import { and, eq, or } from "drizzle-orm";
import type { BetterAuthOptions } from "better-auth";
import { getOAuthState } from "better-auth/api";
import { accountIntegrations, credentialAccounts } from "@/server/db/schema";
import { authExtensionOAuthSignup, uncCloudClientEnabled } from "./extensions";
import { jsonValueSchema } from "@/lib/json-value";
import { recordVerifiedForgeOAuth } from "./forge-oauth-context";
import { readVerifiedCloudGrant, recordCloudRefusal } from "@/server/unc-cloud/callback-context";
import { UNC_CLOUD_PROVIDER } from "@/server/unc-cloud/credential";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

type ValidateUserInfo = NonNullable<NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]>;

export function forgeLinkPolicy(db: AppDbOrTx): ValidateUserInfo {
  return async ({ user, source }) => {
    if (source.method !== "oauth") return;
    const providerId = source.oauth?.providerId;
    if (!providerId) return { error: "no_linked_user" };
    const forgeId = source.oauth?.profile?.id;
    const forgeKey =
      typeof forgeId === "number" || typeof forgeId === "string" ? String(forgeId) : null;
    const admitSignup = async (action: "create-user" | "link-account", userId?: string) => {
      const hook = authExtensionOAuthSignup();
      if (!forgeKey || !hook?.allowsProvider(providerId)) return false;
      const state = await getOAuthState();
      const bound = jsonValueSchema.safeParse(state?.serverContext?.oauthSignup);
      const profile = jsonValueSchema.safeParse(
        Object.fromEntries(
          Object.entries(source.oauth?.profile ?? {}).filter(([, value]) => value !== undefined),
        ),
      );
      if (
        !state ||
        state.link ||
        state.serverContext?.providerId !== providerId ||
        !bound.success ||
        !profile.success
      )
        return false;
      const approved = await hook.admit({
        db,
        providerId,
        providerAccountId: forgeKey,
        profile: profile.data,
        serverContext: bound.data,
        action,
        ...(userId === undefined ? {} : { targetUserId: userId }),
      });
      if (!Object.is(approved, true)) return false;
      recordVerifiedForgeOAuth({
        action,
        providerId,
        providerAccountId: forgeKey,
        userId,
        admitted: true,
      });
      return true;
    };

    if (providerId === UNC_CLOUD_PROVIDER) {
      const link = (await getOAuthState())?.link;
      const grant = readVerifiedCloudGrant();
      if (
        !uncCloudClientEnabled() ||
        source.action !== "link-account" ||
        !link ||
        !grant ||
        link.userId !== grant.userId ||
        user.id !== grant.userId
      )
        return { error: "no_linked_user" };
      const rows = await db
        .select({
          accountId: credentialAccounts.accountId,
          userId: credentialAccounts.userId,
        })
        .from(credentialAccounts)
        .where(
          and(
            eq(credentialAccounts.providerId, UNC_CLOUD_PROVIDER),
            or(
              eq(credentialAccounts.userId, grant.userId),
              eq(credentialAccounts.accountId, grant.claims.sub),
            ),
          ),
        );
      if (rows.some((row) => row.userId === grant.userId && row.accountId !== grant.claims.sub)) {
        recordCloudRefusal("cloud_unlink_first");
        return { error: "cloud_unlink_first" };
      }
      if (rows.some((row) => row.accountId === grant.claims.sub && row.userId !== grant.userId)) {
        recordCloudRefusal("cloud_account_in_use");
        return { error: "cloud_account_in_use" };
      }
      return;
    }
    if (providerId.startsWith("gitlab:")) {
      const [instance] = await db
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.id, providerId.slice(7)),
            eq(accountIntegrations.provider, "gitlab_instance"),
          ),
        )
        .limit(1);
      if (!instance) return { error: "no_linked_user" };
    }
    if (source.action === "create-user")
      return (await admitSignup("create-user")) ? undefined : { error: "no_linked_user" };

    if (typeof user.id !== "string" || !forgeKey) return { error: "no_linked_user" };
    const evidence = { providerId, providerAccountId: forgeKey, userId: user.id, admitted: false };
    if (source.action === "sign-in") {
      recordVerifiedForgeOAuth({ ...evidence, action: "sign-in" });
      return;
    }

    // One link per provider and user. A credential-bearing account requires
    // explicit linking; a target without any credential requires fresh admission.
    const credentials = await db
      .select({
        providerId: credentialAccounts.providerId,
        accountId: credentialAccounts.accountId,
      })
      .from(credentialAccounts)
      .where(eq(credentialAccounts.userId, user.id));
    const existing = credentials.find((credential) => credential.providerId === providerId);
    if (existing && existing.accountId !== forgeKey) return { error: "forge_identity_mismatch" };
    if (!credentials.length)
      return (await admitSignup("link-account", user.id)) ? undefined : { error: "no_linked_user" };
    if ((await getOAuthState())?.link) {
      recordVerifiedForgeOAuth({ ...evidence, action: "link-account" });
      return;
    }
    return { error: "no_linked_user" };
  };
}
