import { seedMcpSecrets } from "../helpers/secrets";
import { describe, expect, it, vi } from "vitest";
import {
  listRedactedAccountIntegrationProjections,
  getRedactedAccountIntegrationProjection,
} from "@/server/integrations/slack/provider-storage";
import { getAuth } from "@/server/auth/auth";
import { accountIntegrations, integrationOauthTokens } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

describe("directory.listAccountIntegrations — OAuth token state", () => {
  it("reports connection presence without exposing OAuth token secrets", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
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

      // Server A: token WITH a refresh token.
      const serverWithRefreshId = crypto.randomUUID();
      // Server B: token WITHOUT a refresh token (expired).
      const serverNoRefreshId = crypto.randomUUID();
      // Server C: no token at all.
      const serverNoTokenId = crypto.randomUUID();
      // Server D: bearer credentials must be reduced to a presence flag.
      const bearerServerId = crypto.randomUUID();

      await db.insert(accountIntegrations).values([
        {
          id: serverWithRefreshId,
          accountId: organizationId,
          provider: "mcp",
          mcpTransport: "http",
          displayName: "with-refresh",
          alias: "with-refresh",
          url: "https://a.example.com/mcp",
          authType: "oauth",
        },
        {
          id: serverNoRefreshId,
          accountId: organizationId,
          provider: "mcp",
          mcpTransport: "http",
          displayName: "no-refresh",
          alias: "no-refresh",
          url: "https://b.example.com/mcp",
          authType: "oauth",
        },
        {
          id: serverNoTokenId,
          accountId: organizationId,
          provider: "mcp",
          mcpTransport: "http",
          displayName: "no-token",
          alias: "no-token",
          url: "https://c.example.com/mcp",
          authType: "oauth",
        },
        {
          id: bearerServerId,
          accountId: organizationId,
          provider: "mcp",
          mcpTransport: "http",
          displayName: "bearer",
          alias: "bearer",
          url: "https://d.example.com/mcp",
          authType: "bearer",
        },
      ]);

      await db.insert(integrationOauthTokens).values([
        {
          id: crypto.randomUUID(),
          accountId: organizationId,
          provider: "mcp",
          accountIntegrationId: serverWithRefreshId,
          expiresAt: new Date(Date.now() + 3600 * 1000),
          tokenEndpoint: "https://a.example.com/oauth/token",
          updatedAt: new Date(),
        },
        {
          id: crypto.randomUUID(),
          accountId: organizationId,
          provider: "mcp",
          accountIntegrationId: serverNoRefreshId,
          expiresAt: new Date(Date.now() - 3600 * 1000),
          tokenEndpoint: "https://b.example.com/oauth/token",
          updatedAt: new Date(),
        },
      ]);

      await seedMcpSecrets(db, {
        accountId: organizationId,
        integrationId: bearerServerId,
        bearerToken: "bearer-secret",
        staticHeaders: { "X-Secret": "header-secret" },
      });
      await seedMcpSecrets(db, {
        accountId: organizationId,
        integrationId: serverWithRefreshId,
        accessToken: "access-a",
        refreshToken: "refresh-a",
      });
      await seedMcpSecrets(db, {
        accountId: organizationId,
        integrationId: serverNoRefreshId,
        accessToken: "access-b",
      });
      const list = await caller.directory.listAccountIntegrations({ accountId: organizationId });

      const withRefresh = list.find((s) => s.id === serverWithRefreshId);
      const noRefresh = list.find((s) => s.id === serverNoRefreshId);
      const noToken = list.find((s) => s.id === serverNoTokenId);
      const bearer = list.find((s) => s.id === bearerServerId);

      expect(withRefresh?.hasOauthConnection).toBe(true);
      expect(withRefresh?.hasRefreshToken).toBe(true);
      expect(withRefresh?.tokenExpiresAt).not.toBeNull();
      expect(noRefresh?.hasOauthConnection).toBe(true);
      expect(noRefresh?.hasRefreshToken).toBe(false);
      expect(noRefresh?.tokenExpiresAt).not.toBeNull();
      expect(noToken?.hasOauthConnection).toBe(false);
      expect(noToken?.hasRefreshToken).toBe(false);
      expect(noToken?.tokenExpiresAt).toBeNull();
      expect(bearer?.hasBearerToken).toBe(true);
      expect(bearer?.bearerToken).toEqual({ last4: "cret" });
      expect(bearer?.staticHeaders).toEqual([{ name: "X-Secret", last4: "cret" }]);
      expect(bearer?.env).toEqual([]);
      expect(JSON.stringify(list)).not.toContain("access-a");
      expect(JSON.stringify(list)).not.toContain("refresh-a");
      expect(JSON.stringify(list)).not.toContain("bearer-secret");
      expect(JSON.stringify(list)).not.toContain("header-secret");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("batches MCP credential projections and skips secrets on non-MCP rows", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { headers, organizationId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "projection@test.local",
      password: "password12345",
      handle: "projection",
      organizationHandle: "projection-account",
    });
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    const caller = appRouter.createCaller(ctx);
    await db.insert(accountIntegrations).values([
      {
        id: "mcp-a",
        accountId: organizationId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "A",
        alias: "a",
        url: "https://a.example.test/mcp",
        authType: "bearer",
      },
      {
        id: "mcp-b",
        accountId: organizationId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "B",
        alias: "b",
        url: "https://b.example.test/mcp",
        authType: "bearer",
      },
      { id: "slack-a", accountId: organizationId, provider: "slack", displayName: "Slack" },
    ]);
    for (const integrationId of ["mcp-a", "mcp-b", "slack-a"]) {
      await seedMcpSecrets(db, {
        accountId: organizationId,
        integrationId,
        bearerToken: `synthetic-bearer-${integrationId}`,
        staticHeaders: { "X-Token": `synthetic-header-${integrationId}` },
      });
    }
    const select = vi.spyOn(db, "select");
    const list = await listRedactedAccountIntegrationProjections(db, organizationId);
    expect(select).toHaveBeenCalledTimes(3);
    select.mockRestore();
    for (const integrationId of ["mcp-a", "mcp-b"]) {
      const expected = {
        bearerToken: { last4: integrationId.slice(-4) },
        staticHeaders: [{ name: "X-Token", last4: integrationId.slice(-4) }],
        env: [],
      };
      expect(list.find((row) => row.id === integrationId)).toMatchObject(expected);
      expect(await getRedactedAccountIntegrationProjection(db, integrationId)).toMatchObject(
        expected,
      );
      expect(await caller.accountMcp.update({ id: integrationId })).toMatchObject(expected);
    }
    expect(list.find((row) => row.id === "slack-a")).toMatchObject({
      bearerToken: null,
      staticHeaders: [],
      env: [],
    });
    expect(await getRedactedAccountIntegrationProjection(db, "slack-a")).toMatchObject({
      bearerToken: null,
      staticHeaders: [],
      env: [],
    });
    expect(JSON.stringify(list)).not.toContain("synthetic-");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("does no secret lookup for an inventory with only non-MCP integrations", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { organizationId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "slack-projection@test.local",
      password: "password12345",
      handle: "slack-projection",
      organizationHandle: "slack-projection-account",
    });
    await db.insert(accountIntegrations).values({
      id: "slack-only",
      accountId: organizationId,
      provider: "slack",
      displayName: "Slack",
    });
    const select = vi.spyOn(db, "select");
    const list = await listRedactedAccountIntegrationProjections(db, organizationId);
    expect(select).toHaveBeenCalledTimes(2);
    select.mockRestore();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ bearerToken: null, staticHeaders: [], env: [] });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("keeps sign-in-only GitLab instances out of project and tool inventories and rejects project mutations", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { encryptGitlabInstanceSecret } = await import("@/server/app-secrets");
    const { scaffoldTask } = await import("../helpers/fixtures");
    const { loadAgentMcpServers } = await import("@/server/engine/mcp-servers");
    const { listAccessibleIntegrations, resolveAccessibleIntegration } =
      await import("@/server/integrations/access");
    const { headers, organizationId, userId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "gitlab-inventory@example.com",
      password: "password12345",
      handle: "inventory",
      organizationHandle: "inventory",
    });
    const f = await scaffoldTask(db, { accountId: organizationId, userId, withWorker: false });
    const id = "gitlab-inventory";
    const ciphertext = encryptGitlabInstanceSecret(id, "instance-secret-last");
    await db.insert(accountIntegrations).values({
      id,
      accountId: organizationId,
      provider: "gitlab_instance",
      displayName: "gitlab.corp",
      externalId: "gitlab.corp",
      config: { applicationId: "app-id", clientSecretCiphertext: ciphertext },
      accessMode: "all_projects",
    });
    const caller = appRouter.createCaller(await createTRPCContext(headers));
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "operator-app-id");
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "operator-secret");
    try {
      const rows = await caller.directory.listAccountIntegrations({ accountId: organizationId });
      expect(rows.find((row) => row.id === id)).toMatchObject({
        host: "gitlab.corp",
        applicationId: "app-id",
        secretLast4: "last",
        health: "configured",
        readOnly: false,
        signInOnly: true,
      });
      expect(rows.find((row) => row.id === "gitlab.com")).toMatchObject({
        host: "gitlab.com",
        applicationId: "operator-app-id",
        secretLast4: null,
        readOnly: true,
        signInOnly: true,
      });
      expect(JSON.stringify(rows)).not.toContain(ciphertext);
      expect(JSON.stringify(rows)).not.toContain("instance-secret");
      expect(JSON.stringify(rows)).not.toContain("operator-secret");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(
      await caller.directory.listProjectIntegrations({ projectId: f.projectId }),
    ).toMatchObject({ integrations: [], totalAccountIntegrations: 0 });
    expect(await listAccessibleIntegrations(db, { projectId: f.projectId })).toEqual([]);
    expect(await loadAgentMcpServers(db, f.coordinator.id)).toEqual([]);
    expect(
      await listAccessibleIntegrations(db, { projectId: f.projectId, provider: "gitlab_instance" }),
    ).toEqual([]);
    expect(
      await resolveAccessibleIntegration(db, {
        projectId: f.projectId,
        accountIntegrationId: id,
        provider: "gitlab_instance",
      }),
    ).toBeNull();
    const expected = {
      code: "BAD_REQUEST",
      message: `GitLab instance integration ${id} is not a project integration`,
    };
    await expect(
      caller.directory.previewIntegrationAccess({
        accountIntegrationId: id,
        mode: "selected_projects",
        projects: [],
      }),
    ).rejects.toMatchObject(expected);
    await expect(
      caller.directory.setIntegrationAccess({
        accountIntegrationId: id,
        accessRevision: 0,
        mode: "selected_projects",
        projects: [],
      }),
    ).rejects.toMatchObject(expected);
    await expect(
      caller.directory.grantProjectAccess({
        accountIntegrationId: id,
        projectId: f.projectId,
        accessRevision: 0,
      }),
    ).rejects.toMatchObject(expected);
    await expect(
      caller.directory.revokeProjectAccess({
        accountIntegrationId: id,
        projectId: f.projectId,
        accessRevision: 0,
      }),
    ).rejects.toMatchObject(expected);
    await expect(
      caller.directory.disconnectIntegration({ accountIntegrationId: id }),
    ).rejects.toMatchObject(expected);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
