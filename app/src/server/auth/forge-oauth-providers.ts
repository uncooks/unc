import { jsonValueSchema } from "@/lib/json-value";
import { z } from "zod";
import { getOAuthState } from "better-auth/api";
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import type { AuthProviderConfiguration } from "./auth";
import { getForgeTokenMinter, type ForgeOAuthProvider } from "@/server/git/forge-token-minter";
import {
  forgeOAuthEndpoints,
  forgeOAuthRedirectUri,
  forgeOAuthFetchOptions,
  encodeForgeScope,
} from "./forge-oauth-endpoints";
import { parseNextLink } from "@/server/git/github-app/client";
import type { PrivateForgeHosts } from "@/server/network/private-forge-hosts";
import { publicFetch } from "@/server/network/public-fetch";
import { recordForgeOAuthExchange, recordForgeOAuthLogin } from "./forge-oauth-context";
import { authExtensionOAuthSignup } from "./extensions";

export const GITLAB_OAUTH_SCOPES = ["openid", "email", "read_user", "write_repository"];
const userId = z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).transform(String);
const githubUser = z.object({
  id: userId,
  login: z.string().min(1),
  name: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
  created_at: z.iso.datetime({ offset: true }).optional().catch(undefined),
});
const githubEmails = z.array(
  z.object({ email: z.email(), primary: z.boolean(), verified: z.boolean() }),
);
const gitlabUser = z.object({
  id: userId,
  username: z.string().min(1),
  name: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
  email: z.email().nullable().optional(),
  confirmed_at: z.string().nullable().optional(),
});

async function fetchProfilePage(
  provider: ForgeOAuthProvider,
  url: string,
  accessToken: string,
  rules?: PrivateForgeHosts,
) {
  try {
    const response = await publicFetch(
      url,
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
      forgeOAuthFetchOptions(provider, url, rules),
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Forge profile request failed");
    }
    return {
      value: jsonValueSchema.parse(await response.json()),
      next: parseNextLink(response.headers.get("link")),
    };
  } catch {
    throw new Error("Forge profile request failed");
  }
}

async function fetchProfile(
  provider: ForgeOAuthProvider,
  url: string,
  accessToken: string,
  rules: PrivateForgeHosts,
) {
  return (await fetchProfilePage(provider, url, accessToken, rules)).value;
}

/** Read the complete bounded email list before choosing the verified primary. */
async function fetchGithubEmails(endpoint: string, accessToken: string) {
  const base = new URL(endpoint);
  base.searchParams.set("per_page", "100");
  let url: URL | null = base;
  const visited = new Set<string>();
  const emails: z.infer<typeof githubEmails> = [];
  for (let page = 0; url && page < 10; page++) {
    if (
      url.protocol !== "https:" ||
      url.origin !== base.origin ||
      url.pathname !== base.pathname ||
      url.username ||
      url.password ||
      url.hash ||
      visited.has(url.href)
    )
      throw new Error("Forge email pagination is invalid");
    visited.add(url.href);
    const response = await fetchProfilePage("github", url.href, accessToken);
    emails.push(...githubEmails.parse(response.value));
    url = response.next ? new URL(response.next, base) : null;
    if (url) url.searchParams.set("per_page", "100");
  }
  if (url) throw new Error("Forge email pagination limit exceeded");
  return emails;
}

function placeholderEmail(accountId: string, providerId: string) {
  return `${accountId}@${providerId.replaceAll(":", "-")}.forge.invalid`;
}

function providerConfiguration(
  providerId: ForgeOAuthProvider,
  clientId: string,
  clientSecret: string,
  rules: PrivateForgeHosts,
  host?: string,
): GenericOAuthConfig {
  const endpoints = forgeOAuthEndpoints(providerId, host);
  const scopes = providerId === "github" ? [] : [...GITLAB_OAUTH_SCOPES];
  const redirectURI = forgeOAuthRedirectUri(providerId);
  const signup = authExtensionOAuthSignup()?.allowsProvider(providerId);
  return {
    providerId,
    clientId,
    clientSecret,
    scopes,
    authorizationUrl: endpoints.authorizationUrl,
    tokenUrl: endpoints.tokenUrl,
    redirectURI,
    pkce: true,
    disableSignUp: !signup,
    overrideUserInfo: false,
    requireEmailVerification: false,
    async getToken({ code, codeVerifier }) {
      const state = await getOAuthState();
      const bound = z.object({ providerId: z.string() }).safeParse(state?.serverContext);
      if (!bound.success || bound.data.providerId !== providerId)
        throw new Error("OAuth provider binding mismatch");
      if (!codeVerifier) throw new Error("OAuth proof key is unavailable");
      const token = await getForgeTokenMinter().exchangeOAuthCode({
        provider: providerId,
        code,
        redirectUri: redirectURI,
        codeVerifier,
      });
      const scope = encodeForgeScope(token.scope ?? scopes.join(" "));
      recordForgeOAuthExchange(providerId, scope, token.clientId);
      return {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? undefined,
        accessTokenExpiresAt: token.accessTokenExpiresAt ?? undefined,
        refreshTokenExpiresAt: token.refreshTokenExpiresAt ?? undefined,
        scopes: scope.split(",").filter(Boolean),
      };
    },
    async getUserInfo(tokens) {
      if (!tokens.accessToken) throw new Error("Forge access token is unavailable");
      try {
        if (providerId === "github") {
          const user = githubUser.parse(
            await fetchProfile(providerId, endpoints.userUrl, tokens.accessToken, rules),
          );
          if (!endpoints.emailsUrl) throw new Error("Forge email endpoint is unavailable");
          const emails = await fetchGithubEmails(endpoints.emailsUrl, tokens.accessToken);
          const email =
            emails.find((entry) => entry.primary && entry.verified) ??
            emails.find((entry) => entry.primary);
          recordForgeOAuthLogin(
            providerId,
            user.login,
            user.created_at === undefined ? undefined : new Date(user.created_at),
          );
          return {
            id: user.id,
            email: email?.email ?? placeholderEmail(user.id, providerId),
            emailVerified: email?.verified ?? false,
            name: user.name?.trim() ? user.name : user.login,
            image: user.avatar_url ?? undefined,
          };
        }
        const user = gitlabUser.parse(
          await fetchProfile(providerId, endpoints.userUrl, tokens.accessToken, rules),
        );
        recordForgeOAuthLogin(providerId, user.username);
        return {
          id: user.id,
          email: user.email ?? placeholderEmail(user.id, providerId),
          emailVerified: !!user.email && user.confirmed_at != null,
          name: user.name?.trim() ? user.name : user.username,
          image: user.avatar_url ?? undefined,
        };
      } catch {
        throw new Error("Forge profile is invalid");
      }
    },
  };
}

export function buildForgeOAuthProviders(
  configuration: AuthProviderConfiguration,
): GenericOAuthConfig[] {
  const providers: GenericOAuthConfig[] = [];
  if (configuration.github)
    providers.push(
      providerConfiguration(
        "github",
        configuration.github.clientId,
        configuration.github.clientSecret,
        [],
      ),
    );
  if (configuration.gitlabCom)
    providers.push(
      providerConfiguration(
        "gitlab",
        configuration.gitlabCom.clientId,
        configuration.gitlabCom.clientSecret,
        [],
      ),
    );
  for (const instance of configuration.gitlabInstances)
    providers.push(
      providerConfiguration(
        `gitlab:${instance.id}`,
        instance.applicationId,
        instance.clientSecret,
        configuration.privateForgeHosts,
        instance.host,
      ),
    );
  return providers;
}
