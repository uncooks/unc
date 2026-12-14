import { getEnvelope, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { sealTestSecret, seedMcpSecrets } from "../helpers/secrets";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { registerClient } from "@modelcontextprotocol/sdk/client/auth.js";
import { getAuth } from "@/server/auth/auth";
import {
  accountIntegrations,
  integrationOauthTokens,
  mcpOauthPending,
  projects,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import * as oauthDiscovery from "@/server/mcp/oauth-discovery";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

vi.mock("@modelcontextprotocol/sdk/client/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/sdk/client/auth.js")>();
  return { ...actual, registerClient: vi.fn() };
});

const PUBLIC_ORIGIN = "http://127.0.0.1:3000";

beforeAll(() => {
  process.env.UNC_PUBLIC_URL = PUBLIC_ORIGIN;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(registerClient).mockReset();
});

const ORIGIN = "https://mb.example.com";
const SERVER_URL = `${ORIGIN}/api/metabase-mcp`;
const PRM_SCOPES = ["agent:query", "agent:search"];
const SCOPE = PRM_SCOPES.join(" ");
const REDIRECT_URI = `${PUBLIC_ORIGIN}/api/mcp-oauth/callback`;

/**
 * Stub discovery so no network is touched.
 * @param canRegister whether the authorization server advertises a registration endpoint.
 */
function stubDiscovery(canRegister = true) {
  vi.spyOn(oauthDiscovery, "discoverServerOAuth").mockResolvedValue({
    authorizationServerUrl: ORIGIN,
    metadata: {
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      ...(canRegister ? { registration_endpoint: `${ORIGIN}/oauth/register` } : {}),
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    },
    resourceMetadata: {
      resource: SERVER_URL,
      scopes_supported: PRM_SCOPES,
    },
  });
}

async function insertToken(db: TestDb, serverId: string) {
  const server = await readServer(db, serverId);
  await db.insert(integrationOauthTokens).values({
    id: crypto.randomUUID(),
    accountId: server.accountId,
    provider: "mcp",
    accountIntegrationId: serverId,
    expiresAt: new Date(Date.now() + 3600 * 1000),
    tokenEndpoint: `${ORIGIN}/oauth/token`,
    updatedAt: new Date(),
  });
  await seedMcpSecrets(db, {
    accountId: server.accountId,
    integrationId: serverId,
    accessToken: "access-old",
    refreshToken: "refresh-old",
  });
}

async function countTokens(db: TestDb, serverId: string) {
  const rows = await db
    .select()
    .from(integrationOauthTokens)
    .where(eq(integrationOauthTokens.accountIntegrationId, serverId));
  for (const name of [SECRET_NAMES.mcpOauthAccessToken, SECRET_NAMES.mcpOauthRefreshToken]) {
    const envelope = await getEnvelope(db, { scope: "account", scopeId: serverId, name });
    if (rows.length === 0 || rows[0]?.needsReauthAt !== null) expect(envelope).toBeNull();
    else {
      expect(typeof envelope?.kid).toBe("string");
      expect(typeof envelope?.enc).toBe("string");
      expect(typeof envelope?.ct).toBe("string");
    }
  }
  return rows.filter((row) => row.needsReauthAt === null).length;
}

async function setup() {
  const { db, pglite } = await createTestDatabase();
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: "alice@example.com",
    password: "password12345",
    handle: "alice",
    organizationHandle: "solo-org",
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  const caller = appRouter.createCaller(ctx);
  const project = must(
    await caller.project.createForAccount({
      accountId: organizationId,
      slug: "proj-a",
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: await sealTestSecret(db, organizationId, "tok"),
    }),
    "project",
  );
  return { db, pglite, caller, accountId: organizationId, projectId: project.id };
}

async function insertServer(
  db: TestDb,
  projectId: string,
  overrides: Partial<typeof accountIntegrations.$inferInsert>,
) {
  const id = crypto.randomUUID();
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new Error(`missing project ${projectId}`);
  await db.insert(accountIntegrations).values({
    id,
    accountId: project.accountId,
    provider: "mcp",
    mcpTransport: "http",
    displayName: "metabase",
    alias: "metabase",
    url: SERVER_URL,
    authType: "oauth",
    ...overrides,
  });
  return id;
}

async function readServer(db: TestDb, id: string) {
  const rows = await db
    .select()
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, id))
    .limit(1);
  return must(rows[0], "server row");
}

/** client_id carried by the authorize URL `initiateOAuth` returns. */
function clientIdOf(authorizationUrl: string) {
  return new URL(authorizationUrl).searchParams.get("client_id");
}

describe("accountMcp.initiateOAuth — dynamic client re-registration", () => {
  it("re-registers when the recorded redirect_uri drifts, and records the new inputs", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      vi.mocked(registerClient).mockResolvedValue({
        client_id: "fresh-client",
        redirect_uris: [REDIRECT_URI],
      });

      // Registered before the public origin moved.
      const id = await insertServer(db, projectId, {
        oauthClientId: "stale-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: "https://old-origin.example.com/api/mcp-oauth/callback",
        oauthClientScope: SCOPE,
      });
      // Token issued to the OLD client — it cannot be refreshed under the new one.
      await insertToken(db, id);

      const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id });

      expect(registerClient).toHaveBeenCalledTimes(1);
      expect(clientIdOf(authorizationUrl)).toBe("fresh-client");
      const row = await readServer(db, id);
      expect(row.oauthClientId).toBe("fresh-client");
      expect(row.oauthClientSource).toBe("dynamic");
      expect(row.oauthClientRedirectUri).toBe(REDIRECT_URI);
      expect(row.oauthClientScope).toBe(SCOPE);
      // The callback fences on the revision after the re-registration bump.
      const [pending] = await db
        .select()
        .from(mcpOauthPending)
        .where(eq(mcpOauthPending.accountIntegrationId, id));
      expect(row.lifecycleRevision).toBe(1);
      expect(pending?.lifecycleRevision).toBe(row.lifecycleRevision);
      expect(await countTokens(db, id)).toBe(0);
      const [token] = await db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, id));
      expect(token?.credentialRevision).toBe(1);
      expect(token?.needsReauthAt).toBeInstanceOf(Date);
      expect(token?.refreshLeaseId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to start an authorization when a revoke lands during dynamic re-registration", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      const id = await insertServer(db, projectId, {
        oauthClientId: "stale-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: "https://old-origin.example.com/api/mcp-oauth/callback",
        oauthClientScope: SCOPE,
      });
      await insertToken(db, id);
      // The admin disconnects while the registration request is in flight.
      vi.mocked(registerClient).mockImplementation(async () => {
        await caller.accountMcp.revokeOAuth({ id });
        return { client_id: "fresh-client", redirect_uris: [REDIRECT_URI] };
      });

      await expect(caller.accountMcp.initiateOAuth({ id })).rejects.toMatchObject({
        code: "CONFLICT",
      });

      const row = await readServer(db, id);
      expect(row.oauthClientId).toBe("stale-client");
      expect(row.lifecycleRevision).toBe(1);
      expect(
        await db.select().from(mcpOauthPending).where(eq(mcpOauthPending.accountIntegrationId, id)),
      ).toEqual([]);
      const [token] = await db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, id));
      expect(token?.needsReauthAt).toBeInstanceOf(Date);
      expect(await countTokens(db, id)).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-registers when the requested scope drifts from the registered scope", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      vi.mocked(registerClient).mockResolvedValue({
        client_id: "rescoped-client",
        redirect_uris: [REDIRECT_URI],
      });

      const id = await insertServer(db, projectId, {
        oauthClientId: "stale-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        oauthClientScope: "agent:query",
      });

      const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id });

      expect(registerClient).toHaveBeenCalledTimes(1);
      expect(clientIdOf(authorizationUrl)).toBe("rescoped-client");
      expect((await readServer(db, id)).oauthClientScope).toBe(SCOPE);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT re-register when the recorded inputs still match", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      const id = await insertServer(db, projectId, {
        oauthClientId: "current-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        oauthClientScope: SCOPE,
      });
      await insertToken(db, id);

      const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id });

      expect(registerClient).not.toHaveBeenCalled();
      expect(clientIdOf(authorizationUrl)).toBe("current-client");
      // A still-valid client keeps its token: re-connecting must not log agents out.
      expect(await countTokens(db, id)).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("treats a reordered scope list as unchanged", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      const id = await insertServer(db, projectId, {
        oauthClientId: "current-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        // Same set, opposite order to what the server now advertises.
        oauthClientScope: [...PRM_SCOPES].reverse().join(" "),
      });

      await caller.accountMcp.initiateOAuth({ id });

      expect(registerClient).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports an actionable error when a stale client cannot be re-registered", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery(false); // no registration_endpoint
      const id = await insertServer(db, projectId, {
        oauthClientId: "stale-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: "https://old-origin.example.com/api/mcp-oauth/callback",
        oauthClientScope: SCOPE,
      });

      await expect(caller.accountMcp.initiateOAuth({ id })).rejects.toThrow(
        /does not support dynamic client registration/,
      );
      expect(registerClient).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fails loudly when re-registering a known-stale client errors", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      vi.mocked(registerClient).mockRejectedValue(new Error("registration endpoint down"));

      const id = await insertServer(db, projectId, {
        oauthClientId: "stale-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: "https://old-origin.example.com/api/mcp-oauth/callback",
        oauthClientScope: SCOPE,
      });

      // Reusing a client we KNOW is stale would only produce the opaque
      // `invalid_request` this whole change exists to eliminate.
      await expect(caller.accountMcp.initiateOAuth({ id })).rejects.toThrow(
        "The stored OAuth client is stale and re-registering it failed. Check the server configuration and reconnect.",
      );
      expect((await readServer(db, id)).oauthClientId).toBe("stale-client");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("heals a legacy row of unknown provenance exactly once", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      vi.mocked(registerClient).mockResolvedValue({
        client_id: "healed-client",
        redirect_uris: [REDIRECT_URI],
      });

      // Legacy row: client id predating provenance tracking.
      const id = await insertServer(db, projectId, { oauthClientId: "legacy-client" });

      const first = await caller.accountMcp.initiateOAuth({ id });
      expect(registerClient).toHaveBeenCalledTimes(1);
      expect(clientIdOf(first.authorizationUrl)).toBe("healed-client");
      expect((await readServer(db, id)).oauthClientSource).toBe("dynamic");

      // Second connect: inputs now recorded and unchanged — no further registration.
      const second = await caller.accountMcp.initiateOAuth({ id });
      expect(registerClient).toHaveBeenCalledTimes(1);
      expect(clientIdOf(second.authorizationUrl)).toBe("healed-client");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never replaces a manually entered client id", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      const id = await insertServer(db, projectId, {
        oauthClientId: "hand-entered",
        oauthClientSource: "manual",
        // Deliberately stale/absent recorded inputs — must still be left alone.
        oauthClientRedirectUri: "https://old-origin.example.com/api/mcp-oauth/callback",
      });

      const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id });

      expect(registerClient).not.toHaveBeenCalled();
      expect(clientIdOf(authorizationUrl)).toBe("hand-entered");
      expect((await readServer(db, id)).oauthClientId).toBe("hand-entered");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a legacy client id when the healing re-registration fails", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      stubDiscovery();
      vi.mocked(registerClient).mockRejectedValue(new Error("registration endpoint down"));

      // Unknown provenance: the stored client may well be fine, so a failed heal
      // must fall through and try it rather than block the connection.
      const id = await insertServer(db, projectId, { oauthClientId: "legacy-client" });
      await insertToken(db, id);

      const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id });

      expect(clientIdOf(authorizationUrl)).toBe("legacy-client");
      const row = await readServer(db, id);
      expect(row.oauthClientId).toBe("legacy-client");
      // Nothing recorded, so the next attempt retries the heal.
      expect(row.oauthClientSource).toBeNull();
      expect(await countTokens(db, id)).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("accountMcp create/update — client id provenance", () => {
  it("marks a client id supplied at creation as manual", async () => {
    const { db, pglite, caller, accountId } = await setup();
    try {
      const created = must(
        await caller.accountMcp.create({
          accountId,
          alias: "metabase",
          url: SERVER_URL,
          authType: "oauth",
          oauthClientId: "user-typed",
        }),
        "created",
      );
      const row = await readServer(db, created.id);
      expect(row.oauthClientSource).toBe("manual");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a dynamic client dynamic when update echoes the unchanged client id", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      const id = await insertServer(db, projectId, {
        oauthClientId: "dyn-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        oauthClientScope: SCOPE,
      });

      // The settings form always sends the currently displayed client id back.
      await caller.accountMcp.update({ id, oauthClientId: "dyn-client", oauthScopes: SCOPE });

      const row = await readServer(db, id);
      expect(row.oauthClientSource).toBe("dynamic");
      expect(row.oauthClientRedirectUri).toBe(REDIRECT_URI);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears a manual client id when the field is emptied, re-enabling registration", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      const id = await insertServer(db, projectId, {
        oauthClientId: "hand-entered",
        oauthClientSource: "manual",
      });
      await insertToken(db, id);

      await caller.accountMcp.update({ id, oauthClientId: null });

      const row = await readServer(db, id);
      expect(row.oauthClientId).toBeNull();
      expect(row.oauthClientSource).toBeNull();
      // The token was issued to the client id just discarded — it cannot be refreshed.
      expect(await countTokens(db, id)).toBe(0);
      const [token] = await db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, id));
      expect(token?.credentialRevision).toBe(1);
      expect(token?.needsReauthAt).toBeInstanceOf(Date);
      expect(token?.refreshLeaseId).toBeNull();

      stubDiscovery();
      vi.mocked(registerClient).mockResolvedValue({
        client_id: "registered-again",
        redirect_uris: [REDIRECT_URI],
      });
      const { authorizationUrl } = await caller.accountMcp.initiateOAuth({ id });
      expect(clientIdOf(authorizationUrl)).toBe("registered-again");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resets the OAuth client and drops the token when the server url changes", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      const id = await insertServer(db, projectId, {
        oauthClientId: "client-at-old-as",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        oauthClientScope: SCOPE,
      });
      await insertToken(db, id);

      await caller.accountMcp.update({ id, url: "https://other.example.com/mcp" });

      const row = await readServer(db, id);
      expect(row.oauthClientId).toBeNull();
      expect(row.oauthClientSource).toBeNull();
      expect(row.oauthClientRedirectUri).toBeNull();
      expect(row.oauthClientScope).toBeNull();
      // The token was issued by the OLD authorization server — never forward it to a new host.
      expect(await countTokens(db, id)).toBe(0);
      const [token] = await db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, id));
      expect(token?.credentialRevision).toBe(1);
      expect(token?.needsReauthAt).toBeInstanceOf(Date);
      expect(token?.refreshLeaseId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the OAuth client when update re-sends the unchanged url", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      const id = await insertServer(db, projectId, {
        oauthClientId: "dyn-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        oauthClientScope: SCOPE,
      });
      await insertToken(db, id);

      await caller.accountMcp.update({ id, url: SERVER_URL, alias: "renamed" });

      const row = await readServer(db, id);
      expect(row.oauthClientId).toBe("dyn-client");
      expect(row.oauthClientSource).toBe("dynamic");
      expect(await countTokens(db, id)).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("is a no-op when every supplied field is unchanged", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      const id = await insertServer(db, projectId, {
        oauthClientId: "dyn-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        oauthClientScope: SCOPE,
      });

      // Only an unchanged client id: nothing lands in the patch.
      const updated = await caller.accountMcp.update({ id, oauthClientId: "dyn-client" });

      expect(updated.oauthClientId).toBe("dyn-client");
      expect((await readServer(db, id)).oauthClientSource).toBe("dynamic");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears configured scopes when the field is emptied", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      const id = await insertServer(db, projectId, { oauthScopes: "agent:query" });

      await caller.accountMcp.update({ id, oauthScopes: null });

      expect((await readServer(db, id)).oauthScopes).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("flips to manual when update changes the client id", async () => {
    const { db, pglite, caller, projectId } = await setup();
    try {
      const id = await insertServer(db, projectId, {
        oauthClientId: "dyn-client",
        oauthClientSource: "dynamic",
        oauthClientRedirectUri: REDIRECT_URI,
        oauthClientScope: SCOPE,
      });
      await insertToken(db, id);

      await caller.accountMcp.update({ id, oauthClientId: "user-typed" });

      const row = await readServer(db, id);
      expect(row.oauthClientId).toBe("user-typed");
      expect(row.oauthClientSource).toBe("manual");
      expect(row.oauthClientRedirectUri).toBeNull();
      expect(row.oauthClientScope).toBeNull();
      expect(await countTokens(db, id)).toBe(0);
      const [token] = await db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, id));
      expect(token?.credentialRevision).toBe(1);
      expect(token?.needsReauthAt).toBeInstanceOf(Date);
      expect(token?.refreshLeaseId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
