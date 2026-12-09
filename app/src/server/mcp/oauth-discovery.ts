import { mcpOAuthFetch } from "./oauth-http";
import { requirePublicHttpUrl } from "@/server/network/public-fetch";
//! OAuth metadata discovery + scope/resource resolution for custom MCP servers.
//!
//! Thin wrapper over the official MCP SDK's client-auth module
//! (`@modelcontextprotocol/sdk/client/auth.js`). The SDK implements the MCP
//! authorization discovery sequence (RFC 9728 Protected Resource Metadata →
//! RFC 8414 / OpenID Connect Authorization Server Metadata), including the
//! path-aware `.well-known` placement that path-based servers (e.g. Metabase at
//! `.../api/metabase-mcp`) require.
//!
//! We add two things the SDK deliberately leaves to the caller:
//!   1. A same-origin **SSRF guard** — the SDK does not restrict which origin an
//!      authorization server / endpoint lives on, so we enforce that the AS
//!      issuer and every endpoint we will hit share the configured server origin.
//!      The issuer is checked BEFORE its metadata is fetched, because the issuer
//!      comes from the (potentially attacker-influenced) protected-resource
//!      metadata `authorization_servers[0]`.
//!   2. Scope selection (SEP-835): prefer user-configured scopes, else the
//!      resource-specific PRM `scopes_supported`. We never fall back to the
//!      authorization-server-wide `scopes_supported`, which can advertise scopes
//!      (e.g. Metabase's `mb:full`) that a dynamically-registered public client
//!      is not granted — requesting those breaks the authorization request.

import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  AuthorizationServerMetadata,
  OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

export interface ServerOAuthDiscovery {
  /** Authorization-server URL (from PRM, or the server origin as fallback). */
  authorizationServerUrl: string;
  /** RFC 8414 / OIDC authorization-server metadata (endpoints, capabilities). */
  metadata: AuthorizationServerMetadata;
  /** RFC 9728 protected-resource metadata, if the server implements it. */
  resourceMetadata?: OAuthProtectedResourceMetadata;
}

function requireSameOrigin(endpoint: string, expectedOrigin: string, label: string): void {
  let endpointOrigin: string;
  try {
    endpointOrigin = new URL(endpoint).origin;
  } catch {
    throw new Error(`OAuth ${label} is not a valid URL: ${endpoint}`);
  }
  if (endpointOrigin !== expectedOrigin) {
    throw new Error(
      `OAuth ${label} origin (${endpointOrigin}) does not match server origin (${expectedOrigin})`,
    );
  }
}

/**
 * Discover OAuth metadata for a custom MCP server, enforcing the same-origin
 * SSRF guard.
 *
 * @param serverUrl  The configured MCP server URL (may include a path).
 * @param fetchImpl  Injectable fetch (for testing); defaults to the public-only pinned transport.
 * @throws Error when discovery fails or an endpoint fails the same-origin guard.
 */
export async function discoverServerOAuth(
  serverUrl: string,
  fetchImpl: FetchLike = mcpOAuthFetch,
): Promise<ServerOAuthDiscovery> {
  requirePublicHttpUrl(serverUrl);

  // 1. RFC 9728 protected-resource metadata (path-aware, origin-root fallback).
  //    Absent/unsupported ⇒ treat the server origin itself as the auth server.
  let resourceMetadata: OAuthProtectedResourceMetadata | undefined;
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(serverUrl, {}, fetchImpl);
  } catch {
    resourceMetadata = undefined;
  }

  const authorizationServerUrl =
    resourceMetadata?.authorization_servers?.[0] ?? new URL("/", serverUrl).href;
  // 2. RFC 8414 / OIDC authorization-server metadata (path-aware, OAuth+OIDC).
  const metadata = await discoverAuthorizationServer(serverUrl, authorizationServerUrl, fetchImpl);
  return { authorizationServerUrl, metadata, resourceMetadata };
}

/**
 * Fetch RFC 8414 / OIDC metadata for a known authorization server, enforcing
 * the same-origin SSRF guard on the issuer (before fetching) and every endpoint.
 *
 * The OAuth callback uses this with the authorization server recorded at
 * initiation, so a protected-resource discovery outage cannot switch servers.
 *
 * @throws Error when discovery fails or an origin fails the same-origin guard.
 */
export async function discoverAuthorizationServer(
  serverUrl: string,
  authorizationServerUrl: string,
  fetchImpl: FetchLike = mcpOAuthFetch,
): Promise<AuthorizationServerMetadata> {
  const serverOrigin = requirePublicHttpUrl(serverUrl).origin;

  // SSRF: the AS issuer must be same-origin BEFORE we fetch its metadata.
  requireSameOrigin(authorizationServerUrl, serverOrigin, "authorization server issuer");

  const metadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, {
    fetchFn: fetchImpl,
  });
  if (!metadata) {
    throw new Error("Could not discover OAuth metadata from server");
  }

  // SSRF: every endpoint we will hit must share the configured server origin.
  requireSameOrigin(metadata.authorization_endpoint, serverOrigin, "authorization_endpoint");
  requireSameOrigin(metadata.token_endpoint, serverOrigin, "token_endpoint");
  if (metadata.registration_endpoint) {
    requireSameOrigin(metadata.registration_endpoint, serverOrigin, "registration_endpoint");
  }
  return metadata;
}

/**
 * Resolve the OAuth `scope` for an authorization/registration request (SEP-835).
 *
 * User-configured scopes win when non-blank; otherwise the resource-specific PRM
 * `scopes_supported`. We intentionally do NOT fall back to the authorization
 * server's global `scopes_supported`: it may list scopes (e.g. Metabase's
 * `mb:full`) the client is not authorized for, which strict servers reject.
 *
 * @returns the space-joined scope string, or undefined when there is nothing to send.
 */
export function resolveOAuthScope(
  configuredScopes: string | null | undefined,
  resourceMetadata: OAuthProtectedResourceMetadata | undefined,
): string | undefined {
  const configured = configuredScopes?.trim();
  if (configured) return configured;
  const prmScopes = resourceMetadata?.scopes_supported;
  return prmScopes && prmScopes.length > 0 ? prmScopes.join(" ") : undefined;
}

/**
 * Resolve the RFC 8707 `resource` indicator for authorization + token exchange.
 *
 * Prefer the PRM-advertised canonical `resource` (validated same-origin), else
 * derive it from the server URL. Callers must use the SAME value on the
 * authorization request and the token exchange so the issued token is
 * audience-bound consistently.
 */
export function resolveResourceUrl(
  serverUrl: string,
  resourceMetadata: OAuthProtectedResourceMetadata | undefined,
): URL {
  if (resourceMetadata?.resource) {
    requireSameOrigin(resourceMetadata.resource, new URL(serverUrl).origin, "protected resource");
    return new URL(resourceMetadata.resource);
  }
  // No PRM: derive the audience from the server URL. Strip a trailing slash
  // (preserving the prior behavior) so the audience is canonical, then let the
  // SDK helper drop any fragment per RFC 8707 §2.
  const stripped = serverUrl.replace(/\/+$/, "");
  return resourceUrlFromServerUrl(stripped.length > 0 ? stripped : serverUrl);
}
