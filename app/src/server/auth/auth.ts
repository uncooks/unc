import {
  buildUncCloudOAuthProvider,
  cloudLinkApiError,
  prepareCloudOAuthStart,
} from "@/server/unc-cloud/provider";
import { recordCloudReturnURLs } from "@/server/unc-cloud/callback-context";
import { UNC_CLOUD_PROVIDER } from "@/server/unc-cloud/credential";
import {
  uncCloudRegistrationBundle,
  type UncCloudRegistrationBundle,
} from "@/server/unc-cloud/settings";
import { jsonValueSchema } from "@/lib/json-value";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { readOnboarding, recordGithubOutcome } from "@/server/onboarding/progress";
import { installSessionHash } from "@/server/git/github-app/install";
import {
  addOAuthServerContext,
  createAuthMiddleware,
  getOAuthState,
  getSessionFromCtx,
} from "better-auth/api";
import { z } from "zod";
import { buildForgeOAuthProviders } from "./forge-oauth-providers";
import { forgeLinkPolicy } from "./forge-link-policy";
import {
  forgeAccountWrite,
  forgeAccountCommitted,
  forgeOAuthCredentialWritten,
} from "./forge-oauth-context";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { serverEnv } from "@/env/server";
import { getDb, type AppDb } from "@/server/db/client";
import { authAdapterSchema, verifications } from "@/server/db/schema";
import {
  authExtensionAdapterSchema,
  authExtensionPlugins,
  authExtensionOAuthSignup,
  authExtensionAccessGate,
  uncCloudClientEnabled,
} from "./extensions";
import { allowAuthOperation } from "./auth-operation";
import { and, eq, gt } from "drizzle-orm";
import { logBetterAuth, type BetterAuthLogLevel } from "./auth-logger";
import { withEncryptedAuthTokens } from "./encrypted-adapter";
import { authInstanceCache, createAuthInstanceCache } from "./instance-cache";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";
import {
  loadGitlabInstances,
  readGitlabComOAuthCredentials,
} from "@/server/integrations/gitlab-instance";
import { readAuthConfigRevision, readAuthConfigSnapshot } from "./auth-config-revision";
import { emailEnabled } from "@/server/email";
import {
  EMAIL_VERIFICATION_TTL_SECONDS,
  enqueueBetterAuthVerificationEmail,
  enqueuePasswordResetEmail,
  PASSWORD_RESET_TTL_SECONDS,
} from "@/server/email/auth-emails";
import { publishNoticesForUserAccounts } from "@/server/engine/user-signals";
import { verifyEmailRefusal } from "./verify-email-guard";
import { authTrustedOrigins } from "./trusted-origins";
import { authRateLimitOptions } from "./rate-limit-storage";
import type { PrivateForgeHosts } from "@/server/network/private-forge-hosts";

export interface AuthProviderConfiguration {
  github: Awaited<ReturnType<typeof loadGithubAppCredentials>>;
  gitlabCom: ReturnType<typeof readGitlabComOAuthCredentials>;
  gitlabInstances: Awaited<ReturnType<typeof loadGitlabInstances>>;
  privateForgeHosts: PrivateForgeHosts;
  uncCloud?: UncCloudRegistrationBundle | null;
}
const configurationByAuth = new WeakMap<object, AuthProviderConfiguration>();

function resolveLogLevel(): BetterAuthLogLevel {
  const raw = (process.env.BETTER_AUTH_LOG_LEVEL ?? "").toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  // Default: "info" — captures errors/warnings/significant lifecycle events
  // without flooding logs with every cookie parse + DB row read. Set
  // BETTER_AUTH_LOG_LEVEL=debug temporarily when investigating an issue.
  return "info";
}

function nextCookiesForServerCalls() {
  const plugin = nextCookies();
  // Direct email sign-ins copy their raw headers at the route boundary. Next's
  // mutable cookie store cannot preserve both host-only and Domain variants.
  return {
    ...plugin,
    hooks: {
      ...plugin.hooks,
      after: plugin.hooks.after.map((hook) => ({
        ...hook,
        matcher: (ctx: Parameters<typeof hook.matcher>[0]) =>
          ctx.path !== "/sign-in/email" && hook.matcher(ctx),
      })),
    },
  };
}

export function buildAuthOptions(db: AppDbOrTx, configuration: AuthProviderConfiguration) {
  const env = serverEnv();
  const baseURL = env.UNC_PUBLIC_URL;
  const cloudProvider = buildUncCloudOAuthProvider(db, configuration.uncCloud);
  const providers = [
    ...buildForgeOAuthProviders(configuration),
    ...(cloudProvider ? [cloudProvider] : []),
  ];
  const email = emailEnabled();

  const subdomains = env.UNC_ACCOUNT_SUBDOMAINS;
  const adapterForExecutor = (executor: AppDbOrTx) =>
    drizzleAdapter(executor, {
      provider: "pg",
      schema: { ...authAdapterSchema, ...authExtensionAdapterSchema() },
      transaction: false,
    });

  return {
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: authTrustedOrigins({ canonicalOrigin: baseURL, subdomains }),
    advanced: {
      // The custom server stamps the client address using the socket peer and
      // UNC_TRUSTED_PROXY_CIDRS before handing the request to Next.
      ipAddress: { ipAddressHeaders: ["x-unc-peer-source"] },
      ...(subdomains
        ? { crossSubDomainCookies: { enabled: true, domain: new URL(baseURL).hostname } }
        : {}),
    },
    database: withEncryptedAuthTokens(adapterForExecutor(db), db, adapterForExecutor),
    account: {
      encryptOAuthTokens: false,
      accountLinking: {
        enabled: true,
        trustedProviders: providers.map((provider) => provider.providerId),
        allowDifferentEmails: true,
        allowUnlinkingAll: false,
      },
      additionalFields: {
        forgeLogin: { type: "string", required: false, input: false, returned: false },
        forgeCreatedAt: { type: "date", required: false, input: false, returned: false },
        oauthClientId: { type: "string", required: false, input: false, returned: false },
      },
    },
    user: {
      validateUserInfo: forgeLinkPolicy(db),
      // Reached only through `user.changeEmail`, which checks the password and
      // the instance-admin allowlist first; `/change-email` itself is disabled.
      changeEmail: { enabled: true },
    },
    // `/update-user` would write `users.image` (and the name) around the tRPC
    // user router and the image upload route, which owns avatar rows and blobs.
    disabledPaths: [
      "/get-access-token",
      "/refresh-token",
      "/account-info",
      "/unlink-account",
      "/update-user",
      "/change-email",
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/verify-email") {
          const token = z.object({ token: z.string() }).safeParse(ctx.query);
          if (!token.success) return undefined;
          const refusal = await verifyEmailRefusal(db, token.data.token);
          if (refusal) throw ctx.redirect(refusal);
          return undefined;
        }
        if (ctx.path === "/reset-password/:token" && authExtensionAccessGate()) {
          const token = z.object({ token: z.string() }).safeParse(ctx.params);
          if (token.success) {
            const verification = await ctx.context.internalAdapter.findVerificationValue(
              `reset-password:${token.data.token}`,
            );
            if (
              verification &&
              verification.expiresAt > new Date() &&
              !(await allowAuthOperation(db, verification.value, "password-reset-redeem"))
            )
              throw ctx.redirect("/login?error=INVALID_TOKEN");
          }
          return undefined;
        }
        if (ctx.path !== "/sign-in/social" && ctx.path !== "/link-social") return undefined;
        const input = z.object({ provider: z.string().min(1) }).safeParse(ctx.body);
        if (!input.success) return undefined;
        if (input.data.provider === UNC_CLOUD_PROVIDER) {
          if (!uncCloudClientEnabled()) throw cloudLinkApiError("not_found", "NOT_FOUND");
          if (ctx.path !== "/link-social") throw cloudLinkApiError("cloud_link_failed");
          const body = z
            .looseObject({
              additionalData: jsonValueSchema.optional(),
              idToken: jsonValueSchema.optional(),
            })
            .safeParse(ctx.body);
          if (!body.success || body.data.idToken !== undefined)
            throw cloudLinkApiError("cloud_link_failed", "BAD_REQUEST");
          const session = await getSessionFromCtx(ctx);
          if (!session) throw cloudLinkApiError("cloud_access_denied");
          const { scopes, binding } = await prepareCloudOAuthStart(
            db,
            session.user.id,
            {
              additionalData: body.data.additionalData,
            },
            configuration.uncCloud ?? null,
          );
          await addOAuthServerContext(binding);
          return { context: { body: { ...body.data, scopes } } };
        }
        await addOAuthServerContext({ providerId: input.data.provider });
        if (
          ctx.path === "/sign-in/social" &&
          providers.some((provider) => provider.providerId === input.data.provider)
        ) {
          const hook = authExtensionOAuthSignup();
          if (hook?.allowsProvider(input.data.provider)) {
            const body = jsonValueSchema.safeParse(ctx.body);
            if (body.success) {
              const bound = await hook.bindStartContext({
                db,
                providerId: input.data.provider,
                request: ctx.request,
                body: body.data,
              });
              if (bound !== undefined)
                await addOAuthServerContext({ oauthSignup: jsonValueSchema.parse(bound) });
            }
          }
        }
        if (ctx.path === "/link-social" && input.data.provider === "github") {
          const session = await getSessionFromCtx(ctx);
          if (session && (await readOnboarding(db, session.user.id))?.step === "git")
            await addOAuthServerContext({
              onboardingSessionHash: installSessionHash(session.session.id),
            });
        }
        return undefined;
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (
          ctx.path === "/callback/unc_cloud" ||
          (ctx.path === "/callback/:id" && ctx.params?.id === UNC_CLOUD_PROVIDER)
        ) {
          const state = await getOAuthState();
          if (state?.serverContext?.providerId === UNC_CLOUD_PROVIDER && state.link)
            recordCloudReturnURLs(state, baseURL);
          return;
        }
        if (
          !(
            ctx.path === "/callback/github" ||
            (ctx.path === "/callback/:id" && ctx.params?.id === "github")
          ) ||
          forgeOAuthCredentialWritten()
        )
          return;
        const state = await getOAuthState();
        if (state?.serverContext?.providerId !== "github" || !state.link) return;
        const session = await getSessionFromCtx(ctx);
        if (
          session &&
          state.link.userId === session.user.id &&
          state.serverContext.onboardingSessionHash === installSessionHash(session.session.id)
        )
          await recordGithubOutcome(db, session.user.id, { step: "link", code: "link_failed" });
      }),
    },
    databaseHooks: {
      session: {
        create: { before: (session) => allowAuthOperation(db, session.userId, "session-create") },
      },
      account: {
        create: { before: forgeAccountWrite, after: (data) => forgeAccountCommitted(db, data) },
        update: { before: forgeAccountWrite, after: (data) => forgeAccountCommitted(db, data) },
      },
      verification: {
        create: {
          before: async (verification) =>
            verification.identifier.startsWith("reset-password:")
              ? allowAuthOperation(db, verification.value, "password-reset-request")
              : true,
        },
        delete: {
          before: async (verification, ctx) =>
            ctx?.path === "/reset-password" &&
            verification.identifier.startsWith("reset-password:") &&
            verification.expiresAt > new Date()
              ? allowAuthOperation(db, verification.value, "password-reset-redeem")
              : true,
        },
      },
    },
    rateLimit: authRateLimitOptions(),
    // better-auth's internal logger goes through `logBetterAuth`: its error
    // catches (e.g. INTERNAL_SERVER_ERROR in get-session, see
    // node_modules/better-auth/dist/api/routes/session.mjs) become OTel ERROR
    // records on the active span. Default level is "info"; set
    // BETTER_AUTH_LOG_LEVEL=debug when investigating a specific issue (no
    // redeploy).
    logger: {
      level: resolveLogLevel(),
      // `...rest` is typed `any[]` by better-auth; narrowed to `ErrorInput[]`
      // at the boundary.
      log: (level, message, ...rest) => {
        logBetterAuth(level, message, rest as Parameters<typeof logBetterAuth>[2]);
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      // Public password signup is closed. Normal users are created by gated server routes:
      // - POST /api/account/sign-up         (allowed only when 0 users exist — onboarding)
      // - POST /api/invitations/[token]/sign-up  (requires a valid pending invitation)
      // Both call manualSignUp() server-side then auth.api.signInEmail() to mint the session.
      disableSignUp: true,
      // Reset and verification need a way to reach the inbox, so both exist
      // only while EMAIL_BACKEND is not `none`.
      ...(email
        ? {
            requireEmailVerification: true,
            revokeSessionsOnPasswordReset: true,
            resetPasswordTokenExpiresIn: PASSWORD_RESET_TTL_SECONDS,
            sendResetPassword: async ({
              user,
              token,
            }: {
              user: { id: string; email: string };
              token: string;
            }) => {
              // Better Auth invokes this callback even when verification.create.before
              // refuses its token. Never send a link for a token that did not land.
              if (authExtensionAccessGate()) {
                const [issued] = await db
                  .select({ id: verifications.id })
                  .from(verifications)
                  .where(
                    and(
                      eq(verifications.identifier, `reset-password:${token}`),
                      eq(verifications.value, user.id),
                      gt(verifications.expiresAt, new Date()),
                    ),
                  )
                  .limit(1);
                if (!issued) return;
              }
              await enqueuePasswordResetEmail(db, { email: user.email, token });
            },
          }
        : {}),
    },
    ...(email
      ? {
          emailVerification: {
            // Signups enqueue their own link in the creating transaction; this
            // covers a password sign-in of an unverified user.
            sendOnSignIn: true,
            autoSignInAfterVerification: true,
            expiresIn: EMAIL_VERIFICATION_TTL_SECONDS,
            sendVerificationEmail: async (input: {
              user: { id: string; email: string };
              url: string;
              token: string;
            }) => {
              if (await allowAuthOperation(db, input.user.id, "verification-email"))
                await enqueueBetterAuthVerificationEmail(db, input);
            },
            // An email change can clear `emailSuppressed` and move the effective
            // git email, so the user's accounts recompute their notices.
            afterEmailVerification: (user: { id: string }) =>
              publishNoticesForUserAccounts(getDb(), user.id),
          },
        }
      : {}),
    plugins: [
      genericOAuth({ config: providers }),
      ...authExtensionPlugins(),
      nextCookiesForServerCalls(),
    ],
  } satisfies import("better-auth").BetterAuthOptions;
}

export type AppAuth = ReturnType<typeof createAuthInstance>;

function createAuthInstance(executor: AppDbOrTx, configuration: AuthProviderConfiguration) {
  const auth = betterAuth(buildAuthOptions(executor, configuration));
  configurationByAuth.set(auth, configuration);
  return auth;
}

/** Await getAuth before BEGIN, then pass that instance here while holding the user lock. */
export function createAuthForExecutor(executor: AppDbOrTx, prepared: AppAuth): AppAuth {
  const configuration = configurationByAuth.get(prepared);
  if (!configuration) throw new Error("Auth configuration is unavailable");
  return createAuthInstance(executor, configuration);
}

async function getAuthFromCache(
  db: AppDb,
  cache: ReturnType<typeof createAuthInstanceCache<AppAuth>>,
): Promise<AppAuth> {
  return cache.get(
    () => readAuthConfigRevision(db),
    async () => {
      const snapshot = await db.transaction(
        async (tx) => {
          const { revision, cloud, privateForgeHosts } = await readAuthConfigSnapshot(
            tx,
            uncCloudClientEnabled(),
          );
          const configuration = {
            github: await loadGithubAppCredentials(tx),
            gitlabCom: readGitlabComOAuthCredentials(),
            gitlabInstances: await loadGitlabInstances(tx),
            privateForgeHosts,
            uncCloud: uncCloudRegistrationBundle(cloud),
          };
          const finalRevision = await readAuthConfigRevision(tx);
          return { revision, finalRevision, configuration };
        },
        { isolationLevel: "repeatable read" },
      );
      if (snapshot.revision !== snapshot.finalRevision)
        throw new Error("Auth configuration changed within snapshot");
      return { revision: snapshot.revision, value: createAuthInstance(db, snapshot.configuration) };
    },
  );
}

/** Independent process-equivalent cache over the same database. */
export function createAuthGetter(db: AppDb): () => Promise<AppAuth> {
  const cache = createAuthInstanceCache<AppAuth>();
  return () => getAuthFromCache(db, cache);
}

export function getAuth(): Promise<AppAuth> {
  return getAuthFromCache(getDb(), authInstanceCache);
}

export { resetAuthForTests } from "./instance-cache";
