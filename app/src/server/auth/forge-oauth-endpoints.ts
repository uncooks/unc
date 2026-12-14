import { loopbackPrivateHostRule } from "@/server/network/loopback-origin";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { canonicalizeGitlabHost } from "@/server/integrations/gitlab-instance/host";
import type { PrivateForgeHosts } from "@/server/network/private-forge-hosts";
import type { PublicFetchOptions } from "@/server/network/public-fetch";
import type { ForgeOAuthProvider } from "@/server/git/forge-token-minter";

export const FORGE_OAUTH_DEADLINE_MS = 10_000;
export const FORGE_OAUTH_MAX_BODY_BYTES = 1024 * 1024;

/** The test seam accepts only an exact HTTPS loopback origin, without a path. */
export function forgeOAuthTestOrigin(): string | null {
  const value = process.env.UNC_E2E_FORGE_OAUTH_ORIGIN;
  if (!process.env.E2E_DB || !value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      /[?#]/.test(value) ||
      !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new Error("UNC_E2E_FORGE_OAUTH_ORIGIN must be an HTTPS loopback origin");
  }
}

export interface ForgeOAuthEndpoints {
  authorizationUrl: string;
  tokenUrl: string;
  userUrl: string;
  emailsUrl: string | null;
}

export function forgeOAuthEndpoints(
  provider: ForgeOAuthProvider,
  host?: string,
): ForgeOAuthEndpoints {
  const fake = forgeOAuthTestOrigin();
  if (provider === "github") {
    return {
      authorizationUrl: `${fake ?? "https://github.com"}/login/oauth/authorize`,
      tokenUrl: `${fake ?? "https://github.com"}/login/oauth/access_token`,
      userUrl: `${fake ?? "https://api.github.com"}/user`,
      emailsUrl: `${fake ?? "https://api.github.com"}/user/emails`,
    };
  }
  if (provider !== "gitlab" && !host) throw new Error("GitLab instance host is required");
  const origin =
    provider === "gitlab"
      ? (fake ?? "https://gitlab.com")
      : `https://${canonicalizeGitlabHost(host ?? "")}`;
  return {
    authorizationUrl: `${origin}/oauth/authorize`,
    tokenUrl: `${origin}/oauth/token`,
    userUrl: `${origin}/api/v4/user`,
    emailsUrl: null,
  };
}

export function forgeOAuthRedirectUri(provider: ForgeOAuthProvider): string {
  return `${resolvePublicOrigin()}/api/auth/callback/${provider}`;
}

/** Shared by code exchange, refresh and callback profile reads. */
export function forgeOAuthFetchOptions(
  provider: ForgeOAuthProvider,
  target: string | URL,
  rules: PrivateForgeHosts = [],
): PublicFetchOptions {
  const url = new URL(target);
  const fake = forgeOAuthTestOrigin();
  const privateHostAllowlist = provider.startsWith("gitlab:") ? [...rules] : [];
  if (fake && url.origin === fake) {
    const rule = loopbackPrivateHostRule(fake);
    const index = privateHostAllowlist.findIndex(({ hostname }) => hostname === rule.hostname);
    if (index >= 0) privateHostAllowlist.splice(index, 1);
    privateHostAllowlist.push(rule);
  }
  return {
    httpsOnly: true,
    maxBodyBytes: FORGE_OAUTH_MAX_BODY_BYTES,
    totalDeadlineMs: FORGE_OAUTH_DEADLINE_MS,
    privateHostAllowlist,
  };
}

/** Better Auth stores scopes as a sorted comma-separated list. */
export function encodeForgeScope(scope: string): string {
  return [...new Set(scope.split(/[\s,]+/).filter(Boolean))].sort().join(",");
}
