//! Decides when a custom MCP server's OAuth client must be (re-)registered.
//!
//! RFC 7591 dynamic client registration binds a client to the exact
//! `redirect_uri`s and `scope` it was registered with. Authorization servers
//! reject an authorization request whose redirect_uri is not in that set, or
//! whose scopes are not a subset of it — Metabase answers both with a single
//! opaque `{"error":"invalid_request"}`. So whenever our callback URL changes
//! (e.g. the public origin moved) or the configured scopes change, a client id
//! stored earlier becomes permanently unusable and must be replaced.
//!
//! We therefore record what each client was registered WITH
//! (`oauthClientRedirectUri` / `oauthClientScope`) plus its provenance
//! (`oauthClientSource`), and re-register on drift — but never replace a client
//! id the user typed in by hand.

export type OAuthClientSource = "dynamic" | "manual";

/** The stored OAuth client fields of an account-owned MCP integration. */
export interface StoredOAuthClient {
  oauthClientId: string | null;
  oauthClientSource: OAuthClientSource | null;
  oauthClientRedirectUri: string | null;
  oauthClientScope: string | null;
}

/** The registration inputs the next authorization request will use. */
export interface CurrentRegistrationInputs {
  redirectUri: string;
  scope: string | undefined;
}

export type RegistrationDecision =
  | {
      register: false;
      /**
       * Set when the stored client IS stale but the authorization server offers no
       * registration endpoint, so we cannot fix it ourselves. The caller surfaces
       * this instead of letting the server answer with an opaque `invalid_request`.
       */
      staleRegistration?: { redirectUri: string | null; scope: string | null };
    }
  | {
      register: true;
      /**
       * - `no-client` — nothing stored yet (first connect).
       * - `drift` — we registered this client, but the redirect_uri or scope changed since.
       * - `unknown-provenance` — legacy row predating provenance tracking: re-register once,
       *   after which it is recorded as `dynamic` and follows the `drift` rule.
       */
      reason: "no-client" | "drift" | "unknown-provenance";
    };

const NO = { register: false } as const;

/**
 * Scope is a SET, and when it comes from the server's own `scopes_supported` the
 * order is whatever that server emitted — compare order-insensitively so a server
 * that reorders its list does not trigger an endless re-registration churn.
 */
function sameScope(a: string | null, b: string | null): boolean {
  const norm = (s: string | null) => [...new Set(s?.split(/\s+/).filter(Boolean) ?? [])].sort();
  const [x, y] = [norm(a), norm(b)];
  return x.length === y.length && x.every((s, i) => s === y[i]);
}

/**
 * @param server        stored client fields of the MCP server row.
 * @param current       redirect_uri + scope the authorization request will use.
 * @param canRegister   whether the authorization server advertises a registration endpoint.
 */
export function decideClientRegistration(
  server: StoredOAuthClient,
  current: CurrentRegistrationInputs,
  canRegister: boolean,
): RegistrationDecision {
  if (!server.oauthClientId) return canRegister ? { register: true, reason: "no-client" } : NO;
  // A hand-entered client id is the user's to manage — never silently replaced.
  if (server.oauthClientSource === "manual") return NO;
  // Legacy row: provenance was not tracked when this client id was stored, so we
  // cannot tell a (possibly stale) dynamic registration from a hand-entered id.
  // Deliberate trade-off — re-register once so genuinely stale legacy clients heal
  // themselves; a hand-entered legacy id is replaced, and the user re-enters it
  // (which then records it as 'manual' and is never touched again).
  if (server.oauthClientSource === null) {
    return canRegister ? { register: true, reason: "unknown-provenance" } : NO;
  }

  const drifted =
    current.redirectUri !== server.oauthClientRedirectUri ||
    !sameScope(current.scope ?? null, server.oauthClientScope);
  if (!drifted) return NO;
  if (!canRegister) {
    return {
      register: false,
      staleRegistration: {
        redirectUri: server.oauthClientRedirectUri,
        scope: server.oauthClientScope,
      },
    };
  }
  return { register: true, reason: "drift" };
}
