import { uncCloudClientEnabled } from "@/server/auth/extensions";
import { isInstanceAdmin } from "@/server/auth/instance-admin";
import { dialOutDecision, uncCloudPublicOrigin } from "@/server/unc-cloud/access";
import { requestCapabilitiesRefresh } from "@/server/unc-cloud/capabilities";
import { readCloudCredential, UNC_CLOUD_PROVIDER } from "@/server/unc-cloud/credential";
import { readUncCloudSettings } from "@/server/unc-cloud/settings";
import { computeUncCloudVisibility, type UncCloudVisibility } from "@/server/unc-cloud/visibility";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { isAPIError } from "better-auth/api";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createAuthForExecutor, getAuth } from "@/server/auth/auth";
import {
  accountIntegrations,
  accounts,
  credentialAccounts,
  members,
  users,
} from "@/server/db/schema";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";
import { inferGitProvider, repoUrlInputSchema } from "@/server/git/repo-url";
import { forgeSenderLinkingAvailable } from "@/server/integrations/forge/sender-linking";
import { readGitlabComOAuthCredentials } from "@/server/integrations/gitlab-instance/config";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { assertMemberOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

interface LinkedAccountView {
  providerId: string;
  kind: "github" | "gitlab_com" | "gitlab_self_hosted";
  displayName: string;
  host: string | null;
  orgSlug: string | null;
  link: { forgeLogin: string | null; linkedAt: string } | null;
  configured: boolean;
  canLink: boolean;
  canUnlink: boolean;
  /** Linked GitHub account on a configured provider: re-run the OAuth link to replace its token. */
  canReconnect: boolean;
}

function requireRequestHeaders(headers: Headers | undefined): Headers {
  if (!headers?.get("cookie"))
    throw new TRPCError({ code: "UNAUTHORIZED", message: "missing_session_cookie" });
  return headers;
}

function authMutationError(error: Error): never {
  if (error instanceof TRPCError) throw error;
  if (isAPIError(error)) {
    const code = error.body?.code;
    if (code === "PASSWORD_ALREADY_SET")
      throw new TRPCError({ code: "CONFLICT", message: "password_already_set" });
    if (code === "SESSION_NOT_FRESH") throw new TRPCError({ code: "FORBIDDEN", message: code });
    if (code === "FAILED_TO_UNLINK_LAST_ACCOUNT")
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "last_sign_in_method" });
    if (code === "ACCOUNT_NOT_FOUND")
      throw new TRPCError({ code: "NOT_FOUND", message: "linked_account_not_found" });
    if (error.statusCode === 401)
      throw new TRPCError({ code: "UNAUTHORIZED", message: "invalid_session" });
    if (error.statusCode === 403)
      throw new TRPCError({ code: "FORBIDDEN", message: "auth_refused" });
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "auth_mutation_failed" });
}

function readSignInMethods(db: AppDbOrTx, userId: string) {
  return db
    .select({
      id: credentialAccounts.id,
      providerId: credentialAccounts.providerId,
      forgeLogin: credentialAccounts.forgeLogin,
      linkedAt: credentialAccounts.createdAt,
      hasPassword: sql<boolean>`${credentialAccounts.password} IS NOT NULL AND ${credentialAccounts.password} <> ''`,
    })
    .from(credentialAccounts)
    .where(
      and(
        eq(credentialAccounts.userId, userId),
        ne(credentialAccounts.providerId, UNC_CLOUD_PROVIDER),
      ),
    )
    .orderBy(asc(credentialAccounts.createdAt), asc(credentialAccounts.id));
}

async function uncCloudLinkedAccount(ctx: {
  db: Parameters<typeof requestCapabilitiesRefresh>[0];
  session: { user: { id: string; email: string } };
}): Promise<{
  visibility: UncCloudVisibility;
  link: { orgSlug: string; scopes: string[]; reauthRequired: boolean } | null;
}> {
  if (!uncCloudClientEnabled()) return { visibility: { state: "hidden" }, link: null };
  const user = ctx.session.user;
  const [settings, link] = await Promise.all([
    readUncCloudSettings(ctx.db),
    readCloudCredential(ctx.db, user.id),
  ]);
  if (dialOutDecision("any").allowed && (await isInstanceAdmin(ctx.db, user)))
    await requestCapabilitiesRefresh(ctx.db);

  const visibility = computeUncCloudVisibility("account", {
    clientEnabled: true,
    settings,
    now: new Date(),
    decision: dialOutDecision,
    publicOrigin: uncCloudPublicOrigin(),
    canCreateRuntime: false,
  });
  return {
    visibility,
    link: link?.cloudOrgSlug
      ? {
          orgSlug: link.cloudOrgSlug,
          scopes: link.cloudScopes ?? [],
          reauthRequired: link.cloudReauthRequiredAt !== null,
        }
      : null,
  };
}

export const linkedAccountsRouter = router({
  forgeLinkAvailability: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), repoUrl: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      const repo = repoUrlInputSchema.safeParse(input.repoUrl);
      if (!repo.success) return null;
      const url = new URL(repo.data);
      if (url.username || url.password || url.pathname.split("/").filter(Boolean).length < 2)
        return null;
      let provider: ReturnType<typeof inferGitProvider>;
      try {
        provider = inferGitProvider(repo.data);
      } catch {
        return null;
      }
      const available = await forgeSenderLinkingAvailable(ctx.db, {
        accountId: input.accountId,
        provider,
        host: url.host,
      });
      return { available, provider };
    }),
  list: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    const credentials = await readSignInMethods(ctx.db, userId);
    const hasPassword = credentials.some(
      (row) => row.providerId === "credential" && row.hasPassword,
    );
    const links = credentials.filter((row) => row.providerId !== "credential");
    const github = await loadGithubAppCredentials(ctx.db);
    const gitlabCom = readGitlabComOAuthCredentials();
    const instances = await ctx.db
      .select({
        id: accountIntegrations.id,
        host: accountIntegrations.externalId,
        orgSlug: accounts.slug,
      })
      .from(accountIntegrations)
      .innerJoin(accounts, eq(accounts.id, accountIntegrations.accountId))
      .where(eq(accountIntegrations.provider, "gitlab_instance"));
    const eligibleInstances = await ctx.db
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .innerJoin(
        members,
        and(eq(members.organizationId, accountIntegrations.accountId), eq(members.userId, userId)),
      )
      .where(eq(accountIntegrations.provider, "gitlab_instance"));
    const eligible = new Set(eligibleInstances.map((row) => `gitlab:${row.id}`));
    const byProvider = new Map<string, LinkedAccountView>();
    const descriptor = (providerId: string): LinkedAccountView | null => {
      if (providerId === "github")
        return {
          providerId,
          kind: "github",
          displayName: "GitHub",
          host: "github.com",
          orgSlug: null,
          link: null,
          configured: github !== null,
          canLink: github !== null,
          canUnlink: false,
          canReconnect: false,
        };
      if (providerId === "gitlab")
        return {
          providerId,
          kind: "gitlab_com",
          displayName: "GitLab.com",
          host: "gitlab.com",
          orgSlug: null,
          link: null,
          configured: gitlabCom !== null,
          canLink: gitlabCom !== null,
          canUnlink: false,
          canReconnect: false,
        };
      if (providerId.startsWith("gitlab:")) {
        const instance = instances.find((row) => `gitlab:${row.id}` === providerId);
        return {
          providerId,
          kind: "gitlab_self_hosted",
          displayName: instance?.host ?? "GitLab",
          host: instance?.host ?? null,
          orgSlug: instance?.orgSlug ?? null,
          link: null,
          configured: instance !== undefined,
          canLink: instance !== undefined && eligible.has(providerId),
          canUnlink: false,
          canReconnect: false,
        };
      }
      return null;
    };
    if (github) {
      const row = descriptor("github");
      if (row) byProvider.set("github", row);
    }
    if (gitlabCom) {
      const row = descriptor("gitlab");
      if (row) byProvider.set("gitlab", row);
    }
    for (const id of eligible) {
      const row = descriptor(id);
      if (row) byProvider.set(id, row);
    }
    for (const link of links) {
      const row = descriptor(link.providerId);
      if (row)
        byProvider.set(link.providerId, {
          ...row,
          link: { forgeLogin: link.forgeLogin, linkedAt: link.linkedAt.toISOString() },
          canLink: false,
          canUnlink: hasPassword || links.length > 1,
          canReconnect: row.kind === "github" && row.configured,
        });
    }
    return {
      hasPassword,
      uncCloud: await uncCloudLinkedAccount(ctx),
      rows: [...byProvider.values()].sort((a, b) => a.providerId.localeCompare(b.providerId)),
    };
  }),

  unlink: protectedProcedure
    .input(z.object({ providerId: z.string().min(1).max(512) }))
    .mutation(async ({ ctx, input }) => {
      if (input.providerId === UNC_CLOUD_PROVIDER)
        throw new TRPCError({ code: "NOT_FOUND", message: "linked_account_not_found" });
      const headers = requireRequestHeaders(ctx.requestHeaders);
      const prepared = await getAuth();
      try {
        return await ctx.db.transaction(async (tx) => {
          const [user] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, ctx.session.user.id))
            .for("update");
          if (!user) throw new TRPCError({ code: "UNAUTHORIZED", message: "invalid_session" });
          const methods = await readSignInMethods(tx, user.id);
          const links = methods.filter((row) => row.providerId !== "credential");
          const target = links.find((row) => row.providerId === input.providerId);
          if (!target)
            throw new TRPCError({ code: "NOT_FOUND", message: "linked_account_not_found" });
          const hasPassword = methods.some(
            (row) => row.providerId === "credential" && row.hasPassword,
          );
          if (!hasPassword && links.length <= 1)
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: "last_sign_in_method" });
          await createAuthForExecutor(tx, prepared).api.unlinkAccount({
            headers,
            body: { accountId: target.id },
          });
          return { ok: true as const };
        });
      } catch (error) {
        return authMutationError(
          error instanceof Error ? error : new Error("Auth operation failed"),
        );
      }
    }),

  setPassword: protectedProcedure
    .input(z.object({ newPassword: z.string().min(12).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const headers = requireRequestHeaders(ctx.requestHeaders);
      try {
        await (
          await getAuth()
        ).api.setPassword({ headers, body: { newPassword: input.newPassword } });
        return { ok: true as const };
      } catch (error) {
        return authMutationError(
          error instanceof Error ? error : new Error("Auth operation failed"),
        );
      }
    }),
});
