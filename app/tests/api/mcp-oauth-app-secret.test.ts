import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";
import { mcpRefreshFailureKey } from "@/server/engine/mcp-refresh-failure";
import { externalFailureCauses } from "@/server/db/schema";
import { createHash } from "node:crypto";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { and, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/mcp-oauth/callback/route";
import { decryptMcpCodeVerifier, encryptMcpCodeVerifier } from "@/server/app-secrets";
import { getAuth } from "@/server/auth/auth";
import {
  accountIntegrations,
  integrationOauthTokens,
  mcpOauthPending,
  members,
  secrets,
} from "@/server/db/schema";
import * as discovery from "@/server/mcp/oauth-discovery";
import { SECRET_NAMES } from "@/server/kbs/secrets-store";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signInEmail, signUpAndCreateOrganization } from "../helpers/fixtures";
import { must } from "../helpers/assert";

vi.mock("@modelcontextprotocol/sdk/client/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/sdk/client/auth.js")>();
  return {
    ...actual,
    exchangeAuthorization: vi.fn(),
    discoverOAuthProtectedResourceMetadata: vi.fn(),
    discoverAuthorizationServerMetadata: vi.fn(),
  };
});

const ORIGIN = "https://oauth.example.test";
const SERVER = `${ORIGIN}/mcp`;
const AS_METADATA = {
  issuer: ORIGIN,
  authorization_endpoint: `${ORIGIN}/authorize`,
  token_endpoint: `${ORIGIN}/token`,
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
};
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let caller: ReturnType<typeof appRouter.createCaller>;
let headers: Headers;
const initiatorEmail = "mcp-secrets@example.test";
const password = "password12345";
const organizationHandle = "mcp-secrets-org";
let accountId: string;
let initiatorUserId: string;
let initiatorSessionId: string;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  const identity = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: initiatorEmail,
    password,
    handle: "mcp-secrets",
    organizationHandle,
  });
  headers = identity.headers;
  accountId = identity.organizationId;
  const ctx = await createTRPCContext(headers);
  initiatorUserId = identity.userId;
  initiatorSessionId = must(ctx.session, "Initiating session").session.id;
  ctx.db = db;
  caller = appRouter.createCaller(ctx);
  await db.insert(accountIntegrations).values({
    id: "mcp",
    accountId,
    provider: "mcp",
    mcpTransport: "http",
    displayName: "Synthetic MCP",
    alias: "synthetic-mcp",
    url: SERVER,
    authType: "oauth",
    oauthClientId: "manual-client",
    oauthClientSource: "manual",
  });
  vi.spyOn(discovery, "discoverServerOAuth").mockResolvedValue({
    authorizationServerUrl: ORIGIN,
    metadata: AS_METADATA,
    resourceMetadata: { resource: SERVER, scopes_supported: ["read"] },
  });
  // The callback fetches metadata from the authorization server recorded at initiation.
  vi.mocked(discoverAuthorizationServerMetadata).mockResolvedValue(AS_METADATA);
  vi.mocked(exchangeAuthorization).mockResolvedValue({
    access_token: "synthetic-upstream-access",
    token_type: "Bearer",
    expires_in: 3600,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(exchangeAuthorization).mockReset();
  vi.mocked(discoverOAuthProtectedResourceMetadata).mockReset();
  vi.mocked(discoverAuthorizationServerMetadata).mockReset();
  await destroyTestDatabase(pglite);
});

async function initiate() {
  const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id: "mcp" });
  const url = new URL(authorizationUrl);
  const state = must(url.searchParams.get("state"), "OAuth state");
  const pending = must(
    (await db.select().from(mcpOauthPending).where(eq(mcpOauthPending.state, state)))[0],
    "Stored pending state",
  );
  expect(pending.codeVerifier).toMatch(/^as1\.test\./);
  const verifier = decryptMcpCodeVerifier(state, pending.codeVerifier);
  expect(pending.codeVerifier).not.toBe(verifier);
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
    url.searchParams.get("code_challenge"),
  );
  return {
    state,
    pending,
    verifier,
    callback: `${pending.redirectUri}?state=${state}&code=synthetic-code`,
  };
}

it("stores ciphertext and gives the original PKCE verifier to SDK token exchange exactly once", async () => {
  const { state, verifier, callback, pending } = await initiate();
  expect(pending).toMatchObject({ initiatorUserId, initiatorSessionId });
  const response = await GET(new Request(callback, { headers }));
  expect(response.status).toBe(307);
  expect(
    new URL(must(response.headers.get("location"), "Redirect")).searchParams.get("mcpConnected"),
  ).toBe("synthetic-mcp");
  expect(exchangeAuthorization).toHaveBeenCalledOnce();
  expect(vi.mocked(exchangeAuthorization).mock.calls[0]?.[1]).toMatchObject({
    codeVerifier: verifier,
    authorizationCode: "synthetic-code",
  });
  expect(vi.mocked(exchangeAuthorization).mock.calls[0]?.[1].resource?.toString()).toBe(SERVER);
  expect(await db.select().from(mcpOauthPending).where(eq(mcpOauthPending.state, state))).toEqual(
    [],
  );
  expect(await db.select().from(integrationOauthTokens)).toHaveLength(1);
  await GET(new Request(callback, { headers }));
  expect(exchangeAuthorization).toHaveBeenCalledOnce();
});

it("rejects a verifier encrypted for a different state before provider exchange", async () => {
  const { state, callback } = await initiate();
  await db
    .update(mcpOauthPending)
    .set({ codeVerifier: encryptMcpCodeVerifier("different-state", "synthetic-verifier") })
    .where(eq(mcpOauthPending.state, state));
  const response = await GET(new Request(callback, { headers }));
  const redirect = must(response.headers.get("location"), "Redirect");
  expect(new URL(redirect).searchParams.get("mcpError")).toBe("token_exchange_failed");
  expect(redirect).not.toContain("synthetic-verifier");
  expect(redirect).not.toContain("as1.");
  expect(exchangeAuthorization).not.toHaveBeenCalled();
  expect(await db.select().from(mcpOauthPending)).toEqual([]);
  expect(await db.select().from(integrationOauthTokens)).toEqual([]);
});

it.each([
  { scenario: "a different admin of the same account", error: "session_mismatch" },
  { scenario: "the same user in a different session", error: "session_mismatch" },
  { scenario: "an admin of another account", error: "session_mismatch" },
  { scenario: "the initiator after demotion", error: "admin_required" },
  { scenario: "anonymous", error: "admin_required" },
  { scenario: "a legacy row with no initiator", error: "session_mismatch" },
] as const)(
  "refuses $scenario without consuming or disclosing state",
  async ({ scenario, error }) => {
    const { state, callback } = await initiate();
    let requestHeaders = headers;
    switch (scenario) {
      case "a different admin of the same account":
      case "an admin of another account": {
        const sameAccount = scenario === "a different admin of the same account";
        const other = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email: "other-admin@example.test",
          handle: "other-admin",
          password,
          organizationHandle: sameAccount ? organizationHandle : "another-org",
        });
        await db
          .update(members)
          .set({ role: "admin" })
          .where(
            and(eq(members.organizationId, other.organizationId), eq(members.userId, other.userId)),
          );
        requestHeaders = other.headers;
        break;
      }
      case "the same user in a different session": {
        requestHeaders = await signInEmail({
          auth: await getAuth(),
          email: initiatorEmail,
          password,
        });
        const second = must((await createTRPCContext(requestHeaders)).session, "Second session");
        expect(second.user.id).toBe(initiatorUserId);
        expect(second.session.id).not.toBe(initiatorSessionId);
        break;
      }
      case "the initiator after demotion":
        await db
          .update(members)
          .set({ role: "member" })
          .where(and(eq(members.organizationId, accountId), eq(members.userId, initiatorUserId)));
        break;
      case "anonymous":
        requestHeaders = new Headers();
        break;
      case "a legacy row with no initiator":
        await db
          .update(mcpOauthPending)
          .set({ initiatorUserId: null, initiatorSessionId: null })
          .where(eq(mcpOauthPending.state, state));
        break;
    }
    const response = await GET(new Request(callback, { headers: requestHeaders }));
    expect(response.status).toBe(307);
    const redirect = new URL(must(response.headers.get("location"), "Redirect"));
    expect(redirect.pathname + redirect.search).toBe(`/home?mcpError=${error}`);
    expect(exchangeAuthorization).not.toHaveBeenCalled();
    expect(await db.select().from(integrationOauthTokens)).toEqual([]);
    expect(
      await db.select().from(mcpOauthPending).where(eq(mcpOauthPending.state, state)),
    ).toHaveLength(1);
  },
);

it("consumes expired encrypted pending rows without exchanging tokens", async () => {
  const { state, callback } = await initiate();
  await db
    .update(mcpOauthPending)
    .set({ expiresAt: new Date(0) })
    .where(eq(mcpOauthPending.state, state));
  const response = await GET(new Request(callback, { headers }));
  expect(
    new URL(must(response.headers.get("location"), "Redirect")).searchParams.get("mcpError"),
  ).toBe("expired_state");
  expect(exchangeAuthorization).not.toHaveBeenCalled();
  expect(await db.select().from(mcpOauthPending)).toEqual([]);
});

it("reauthorization clears the refresh cause and fences pre-rotation failures", async () => {
  const admission = await externalCauseGate(db, mcpRefreshFailureKey(accountId, "mcp"));
  const failure = externalFailureReport(admission, { class: "invalid_grant" });
  await recordExternalFailure(db, failure);
  expect((await db.select().from(externalFailureCauses))[0]?.blockedAt).toBeInstanceOf(Date);
  const { callback } = await initiate();
  await GET(new Request(callback, { headers }));
  expect((await db.select().from(externalFailureCauses))[0]).toMatchObject({
    blockedAt: null,
    firstFailedAt: null,
  });
  expect(await recordExternalFailure(db, failure)).toBeNull();
});

it("an admin revoke committed right after the callback claims state keeps the integration disconnected", async () => {
  // Connected first, so the revoke has credentials to remove and a marker to set.
  const first = await initiate();
  await GET(new Request(first.callback, { headers }));
  expect(
    await db.select().from(secrets).where(eq(secrets.name, SECRET_NAMES.mcpOauthAccessToken)),
  ).toHaveLength(1);
  vi.mocked(exchangeAuthorization).mockResolvedValue({
    access_token: "synthetic-reconnect-access",
    refresh_token: "synthetic-reconnect-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  });
  const { callback } = await initiate();
  // Run revokeOAuth in the gap between the callback's pending-row claim and the
  // rest of the callback: the revocation must hold.
  const originalDelete = db.delete.bind(db);
  let armed = true;
  vi.spyOn(db, "delete").mockImplementation((table) => {
    const query = originalDelete(table);
    if (table !== mcpOauthPending) return query;
    const where = query.where.bind(query);
    return Object.assign(query, {
      where: (...args: Parameters<typeof query.where>) => {
        const filtered = where(...args);
        const returning = filtered.returning.bind(filtered);
        return Object.assign(filtered, {
          returning: () =>
            returning().then(async (rows) => {
              if (armed) {
                armed = false;
                await caller.accountMcp.revokeOAuth({ id: "mcp" });
              }
              return rows;
            }),
        });
      },
    });
  });
  const response = await GET(new Request(callback, { headers }));
  expect(armed).toBe(false);
  expect(
    new URL(must(response.headers.get("location"), "Redirect")).searchParams.get("mcpError"),
  ).toBe("server_changed");
  expect(
    await db
      .select()
      .from(secrets)
      .where(
        inArray(secrets.name, [
          SECRET_NAMES.mcpOauthAccessToken,
          SECRET_NAMES.mcpOauthRefreshToken,
        ]),
      ),
  ).toEqual([]);
  const [token] = await db.select().from(integrationOauthTokens);
  expect(token?.needsReauthAt).toBeInstanceOf(Date);
  expect(token?.credentialRevision).toBe(2);
});

it("exchanges with the canonical resource sent at initiation when protected-resource discovery fails during the callback", async () => {
  vi.mocked(discovery.discoverServerOAuth).mockRestore();
  const canonical = `${ORIGIN}/canonical-resource`;
  // A path-based issuer, distinct from the origin fallback used when PRM is absent.
  const issuer = `${ORIGIN}/oauth/tenant`;
  vi.mocked(discoverOAuthProtectedResourceMetadata)
    .mockResolvedValueOnce({ resource: canonical, authorization_servers: [issuer] })
    .mockRejectedValue(new Error("HTTP 503"));
  vi.mocked(discoverAuthorizationServerMetadata).mockImplementation((url) =>
    Promise.resolve(String(url) === issuer ? { ...AS_METADATA, issuer } : undefined),
  );
  const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id: "mcp" });
  expect(new URL(authorizationUrl).searchParams.get("resource")).toBe(canonical);
  const state = must(new URL(authorizationUrl).searchParams.get("state"), "OAuth state");
  const pending = must(
    (await db.select().from(mcpOauthPending).where(eq(mcpOauthPending.state, state)))[0],
    "Stored pending state",
  );
  const response = await GET(
    new Request(`${pending.redirectUri}?state=${state}&code=synthetic-code`, { headers }),
  );
  expect(
    new URL(must(response.headers.get("location"), "Redirect")).searchParams.get("mcpConnected"),
  ).toBe("synthetic-mcp");
  // URL instances have no own enumerable fields, so compare the serialized value.
  expect(vi.mocked(exchangeAuthorization).mock.calls[0]?.[1].resource?.toString()).toBe(canonical);
  expect(String(vi.mocked(exchangeAuthorization).mock.calls[0]?.[0])).toBe(issuer);
  expect(
    vi.mocked(discoverAuthorizationServerMetadata).mock.calls.map(([url]) => String(url)),
  ).toEqual([issuer, issuer]);
});

it("a transient authorization-server discovery failure during the callback leaves state retryable", async () => {
  const { state, callback } = await initiate();
  vi.mocked(discovery.discoverServerOAuth).mockRestore();
  vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValue({
    resource: SERVER,
    authorization_servers: [ORIGIN],
  });
  vi.mocked(discoverAuthorizationServerMetadata)
    .mockRejectedValueOnce(new Error("HTTP 503"))
    .mockResolvedValue(AS_METADATA);
  const failed = await GET(new Request(callback, { headers }));
  expect(
    new URL(must(failed.headers.get("location"), "Redirect")).searchParams.get("mcpError"),
  ).toBe("discovery_failed");
  expect(exchangeAuthorization).not.toHaveBeenCalled();
  expect(
    await db.select().from(mcpOauthPending).where(eq(mcpOauthPending.state, state)),
  ).toHaveLength(1);
  const retried = await GET(new Request(callback, { headers }));
  expect(
    new URL(must(retried.headers.get("location"), "Redirect")).searchParams.get("mcpConnected"),
  ).toBe("synthetic-mcp");
  expect(exchangeAuthorization).toHaveBeenCalledOnce();
});
