import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { mcpSecretBinding, type SealedSecretInput } from "@/lib/sealed-secret";
import {
  accountIntegrationProjects,
  accountIntegrations,
  integrationOauthTokens,
  members,
} from "@/server/db/schema";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { accountMcpRouter } from "@/server/trpc/routers/account-mcp";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { sealTestSecret } from "../helpers/secrets";

const url = "https://127.0.0.1:9443/mcp";
const plaintext = "synthetic-e2e-mcp-credential";
type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function context(db: TestDb, fixture: Scaffold) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "e2e-mcp-session",
        userId: fixture.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "synthetic-session",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: "Fixture admin",
        email: "e2e-mcp@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describe("nested-runtime MCP e2e fixtures", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let fixture: Scaffold;
  let caller: ReturnType<typeof e2eRouter.createCaller>;
  let bearerToken: SealedSecretInput;

  beforeEach(async () => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_E2E_ALLOW_NESTED_RUNTIME", "1");
    ({ db, pglite } = await createTestDatabase());
    fixture = await scaffoldTask(db, { withWorker: false, repository: false });
    caller = e2eRouter.createCaller(context(db, fixture));
    bearerToken = await sealTestSecret(
      db,
      fixture.accountId,
      plaintext,
      mcpSecretBinding("mcp-bearer", url),
    );
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
    vi.unstubAllEnvs();
  });

  const bearer = () => ({
    accountId: fixture.accountId,
    projectId: fixture.projectId,
    alias: "loopback-fixture",
    url,
    authType: "bearer" as const,
    bearerToken,
  });

  async function oauth() {
    return {
      accountId: fixture.accountId,
      projectId: fixture.projectId,
      alias: "oauth-fixture",
      url,
      authType: "oauth" as const,
      oauthClientId: "fixture-client",
      accessToken: await sealTestSecret(
        db,
        fixture.accountId,
        "synthetic-access-secret",
        mcpSecretBinding("mcp-oauth-access", url),
      ),
      refreshToken: await sealTestSecret(
        db,
        fixture.accountId,
        "synthetic-refresh-secret",
        mcpSecretBinding("mcp-oauth-refresh", url),
      ),
    };
  }

  it("requires both gates before fixture writes and OAuth inspection", async () => {
    for (const [e2e, nested] of [
      ["vitest", "1"],
      ["pglite", "0"],
    ]) {
      vi.stubEnv("E2E_DB", e2e);
      vi.stubEnv("UNC_E2E_ALLOW_NESTED_RUNTIME", nested);
      await expect(caller.seedLoopbackMcpIntegration(bearer())).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        caller.inspectMcpOAuthState({ accountId: fixture.accountId, integrationId: "missing" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await db.select().from(accountIntegrations)).toEqual([]);
  });

  it("requires authentication and account admin for both new procedures", async () => {
    const anonymous = e2eRouter.createCaller({ ...context(db, fixture), session: null });
    await expect(anonymous.seedLoopbackMcpIntegration(bearer())).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      anonymous.inspectMcpOAuthState({ accountId: fixture.accountId, integrationId: "missing" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await db
      .update(members)
      .set({ role: "member" })
      .where(
        and(eq(members.organizationId, fixture.accountId), eq(members.userId, fixture.userId)),
      );
    await expect(caller.seedLoopbackMcpIntegration(bearer())).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.inspectMcpOAuthState({ accountId: fixture.accountId, integrationId: "missing" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("uses the project access writer and exposes ciphertext with bindings", async () => {
    const result = await caller.seedLoopbackMcpIntegration(bearer());
    expect(Object.keys(result)).toEqual(["integrationId"]);
    const [integration] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, result.integrationId));
    expect(integration).toMatchObject({
      accountId: fixture.accountId,
      provider: "mcp",
      authType: "bearer",
      accessMode: "selected_projects",
      accessRevision: 1,
    });
    expect(await db.select().from(accountIntegrationProjects)).toEqual([
      {
        accountId: fixture.accountId,
        accountIntegrationId: result.integrationId,
        projectId: fixture.projectId,
      },
    ]);
    const state = await caller.inspectSecrets({ accountId: fixture.accountId });
    expect(state.secrets.find((row) => row.scopeId === result.integrationId)).toMatchObject({
      scope: "account",
      name: "mcp_bearer_token",
      kid: bearerToken.envelope.kid,
      ciphertext: `${bearerToken.envelope.enc}.${bearerToken.envelope.ct}`,
      bindPurpose: "mcp-bearer",
      bindTarget: url,
      bindLabel: "",
    });
    expect(JSON.stringify(state)).not.toContain(plaintext);
  });

  it.each(["default", "explicit"] as const)(
    "inspects %s OAuth expiry, revision and sealed credentials",
    async (expiryMode) => {
      const input = await oauth();
      const before = Date.now();
      const expiresAt = new Date(before + 7_200_000);
      const { integrationId } = await caller.seedLoopbackMcpIntegration({
        ...input,
        ...(expiryMode === "explicit" ? { expiresAt: expiresAt.toISOString() } : {}),
      });
      const after = Date.now();
      const updatedAt = new Date("2026-06-15T12:00:00.123Z");
      await db
        .update(integrationOauthTokens)
        .set({ updatedAt })
        .where(eq(integrationOauthTokens.accountIntegrationId, integrationId));
      const state = await caller.inspectMcpOAuthState({
        accountId: fixture.accountId,
        integrationId,
      });
      expect(state).toMatchObject({
        credentialRevision: 1,
        needsReauthAt: null,
        refreshLeaseId: null,
      });
      if (expiryMode === "explicit") expect(state.expiresAt).toEqual(expiresAt);
      else {
        expect(state.expiresAt?.getTime()).toBeGreaterThanOrEqual(before + 7_200_000);
        expect(state.expiresAt?.getTime()).toBeLessThanOrEqual(after + 7_200_000);
      }
      expect(state.updatedAt).toEqual(updatedAt);
      for (const [name, sealed, purpose] of [
        ["accessToken", input.accessToken, "mcp-oauth-access"],
        ["refreshToken", input.refreshToken, "mcp-oauth-refresh"],
      ] as const) {
        expect(state[name]).toEqual({
          kid: sealed.envelope.kid,
          ciphertext: `${sealed.envelope.enc}.${sealed.envelope.ct}`,
          bindPurpose: purpose,
          bindTarget: url,
          bindLabel: "",
        });
      }
      expect(JSON.stringify(state)).not.toContain("synthetic-access-secret");
      expect(JSON.stringify(state)).not.toContain("synthetic-refresh-secret");
    },
  );

  it("refuses public, non-HTTPS and nonfixture loopback destinations", async () => {
    for (const destination of [
      "http://127.0.0.1:9443/mcp",
      "https://localhost:9443/mcp",
      "https://mcp.example.test/mcp",
      "https://[::1]:9443/mcp",
      "https://user@127.0.0.1:9443/mcp",
      "https://127.0.0.1:9443/mcp#fragment",
    ]) {
      await expect(
        caller.seedLoopbackMcpIntegration({ ...bearer(), url: destination }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(await db.select().from(accountIntegrations)).toEqual([]);
  });

  it("keeps production MCP URL validation active inside the e2e gates", async () => {
    await expect(
      accountMcpRouter.createCaller(context(db, fixture)).create({
        accountId: fixture.accountId,
        alias: "production-rejects-loopback",
        url,
        authType: "bearer",
        bearerToken,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects plaintext and unknown credential fields", async () => {
    await expect(
      caller.seedLoopbackMcpIntegration({
        ...bearer(),
        bearerToken: plaintext as never,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const extra = { ...bearer(), bearerToken: { ...bearerToken, plaintext } };
    await expect(caller.seedLoopbackMcpIntegration(extra)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await db.select().from(accountIntegrations)).toEqual([]);
  });

  it("rolls back the integration when a token has the wrong purpose, target or account key", async () => {
    const foreign = await scaffoldTask(db, { withWorker: false, repository: false });
    const invalid = [
      await sealTestSecret(
        db,
        fixture.accountId,
        plaintext,
        mcpSecretBinding("mcp-oauth-access", url),
      ),
      await sealTestSecret(
        db,
        fixture.accountId,
        plaintext,
        mcpSecretBinding("mcp-bearer", `${url}/other`),
      ),
      await sealTestSecret(db, foreign.accountId, plaintext, mcpSecretBinding("mcp-bearer", url)),
    ];
    for (const token of invalid)
      await expect(
        caller.seedLoopbackMcpIntegration({ ...bearer(), bearerToken: token }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await db.select().from(accountIntegrations)).toEqual([]);
  });

  it("fences projects and OAuth inspection to the requested account", async () => {
    const foreign = await scaffoldTask(db, { withWorker: false, repository: false });
    await db.insert(members).values({
      id: ulid(),
      organizationId: foreign.accountId,
      userId: fixture.userId,
      role: "admin",
      createdAt: new Date(),
    });
    await expect(
      caller.seedLoopbackMcpIntegration({ ...bearer(), projectId: foreign.projectId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const { integrationId } = await caller.seedLoopbackMcpIntegration(await oauth());
    await expect(
      caller.inspectMcpOAuthState({ accountId: foreign.accountId, integrationId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      e2eRouter
        .createCaller(context(db, foreign))
        .inspectMcpOAuthState({ accountId: fixture.accountId, integrationId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses an already-expiring OAuth fixture", async () => {
    await expect(
      caller.seedLoopbackMcpIntegration({
        ...(await oauth()),
        expiresAt: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await db.select().from(accountIntegrations)).toEqual([]);
  });
});
