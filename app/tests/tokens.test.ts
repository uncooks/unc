import { sealTestSecret } from "./helpers/secrets";
import { getDb } from "@/server/db/client";
import { describe, expect, it, beforeEach } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { agents, tasks, userApiTokens } from "@/server/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { must } from "./helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "./helpers/db";
import { signUpAndCreateOrganization } from "./helpers/fixtures";
import { readTaskStatus } from "./helpers/task-lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
});

async function adminCaller() {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: "admin@example.com",
    password: "password12345",
    handle: "admin",
    organizationHandle: "test-org",
  });
  const ctx = await createTRPCContext(headers);
  return { caller: appRouter.createCaller(ctx), organizationId };
}

describe("tokens router", () => {
  describe("create", () => {
    it("happy path: returns token metadata and creates agent row", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller();
        const project = must(
          await caller.project.createForAccount({
            accountId: organizationId,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
          }),
          "project create",
        );

        // project.createForAccount already creates and links the Manager
        // role; no need to create another (duplicate active names are now
        // rejected by `roles_project_name_active_uidx`).

        // Create a token
        const result = must(
          await caller.tokens.create({
            label: "Test Token",
            projectId: project.id,
          }),
          "token create",
        );

        // Assert the returned metadata
        expect(result).toHaveProperty("rawToken");
        expect(result).toHaveProperty("id");
        expect(result.prefix).toBe("unc_pat_");
        expect(result.lastFour).toHaveLength(4);
        expect(result.label).toBe("Test Token");
        expect(result).toHaveProperty("createdAt");

        // Assert DB row has correct tokenHash
        const tokenRows = await db
          .select()
          .from(userApiTokens)
          .where(eq(userApiTokens.id, result.id))
          .limit(1);
        const token = tokenRows[0];
        expect(token).toBeDefined();
        if (!token) throw new Error("token not found");
        expect(token.tokenHash).toBeDefined();
        expect(token.tokenLastFour).toBe(result.lastFour);
        expect(token.revokedAt).toBeNull();
        expect(token.agentId).toBeDefined();

        // Assert agent row was created with correct properties
        const agentRows = await db
          .select()
          .from(agents)
          .where(eq(agents.id, token.agentId))
          .limit(1);
        const agent = agentRows[0];
        expect(agent).toBeDefined();
        if (!agent) throw new Error("agent not found");
        expect(agent.source).toBe("client_mcp");
        expect(agent.runtimeId).toBeNull();
        expect(agent.state).toBe("unknown");

        // Assert manager task was created
        const taskRows = await db
          .select()
          .from(tasks)
          .where(
            and(
              eq(tasks.projectId, project.id),
              eq(tasks.kind, "manager"),
              eq(tasks.createdBy, token.userId),
            ),
          )
          .limit(1);
        const task = taskRows[0];
        expect(task).toBeDefined();
        if (!task) throw new Error("task not found");
        // A client-MCP token creates a durable manager identity, but does not
        // start its task. The first authenticated manager spawn owns the
        // guarded created -> running transition.
        expect(await readTaskStatus(db, task.id)).toBe("created");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("create twice for same project reuses manager task", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller();
        const project = must(
          await caller.project.createForAccount({
            accountId: organizationId,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
          }),
          "project create",
        );

        // Create first token
        const token1 = must(
          await caller.tokens.create({
            label: "Token 1",
            projectId: project.id,
          }),
          "token 1 create",
        );

        // Create second token
        const token2 = must(
          await caller.tokens.create({
            label: "Token 2",
            projectId: project.id,
          }),
          "token 2 create",
        );

        // Both tokens should reference different agents
        const t1Row = (
          await db.select().from(userApiTokens).where(eq(userApiTokens.id, token1.id)).limit(1)
        )[0];
        const t2Row = (
          await db.select().from(userApiTokens).where(eq(userApiTokens.id, token2.id)).limit(1)
        )[0];

        expect(t1Row?.agentId).not.toBe(t2Row?.agentId);

        // But they should reference the same manager task
        if (!t1Row || !t2Row) throw new Error("tokens not found");
        const a1 = (await db.select().from(agents).where(eq(agents.id, t1Row.agentId)).limit(1))[0];
        const a2 = (await db.select().from(agents).where(eq(agents.id, t2Row.agentId)).limit(1))[0];

        if (!a1 || !a2) throw new Error("agents not found");
        expect(a1.taskId).toBe(a2.taskId);

        // Assert only one manager task exists
        const managerTasks = await db
          .select()
          .from(tasks)
          .where(
            and(
              eq(tasks.projectId, project.id),
              eq(tasks.kind, "manager"),
              isNull(tasks.workflowId),
            ),
          );

        expect(managerTasks).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("list", () => {
    it("returns token metadata without secrets", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller();
        const project = must(
          await caller.project.createForAccount({
            accountId: organizationId,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
          }),
          "project create",
        );

        // Create a token
        await caller.tokens.create({
          label: "Test Token",
          projectId: project.id,
        });

        // List tokens
        const tokens = await caller.tokens.list();

        expect(tokens).toHaveLength(1);
        const token = tokens[0];
        if (!token) throw new Error("token not found");
        expect(token.label).toBe("Test Token");
        expect(token).toHaveProperty("tokenPrefix");
        expect(token).toHaveProperty("tokenLastFour");
        expect(token).toHaveProperty("createdAt");
        // Assert secrets are not returned
        expect(token).not.toHaveProperty("tokenHash");
        expect(token).not.toHaveProperty("rawToken");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("refresh", () => {
    it("returns new raw token, updates hash, preserves agent", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller();
        const project = must(
          await caller.project.createForAccount({
            accountId: organizationId,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
          }),
          "project create",
        );

        // Create a token
        const created = must(
          await caller.tokens.create({
            label: "Test Token",
            projectId: project.id,
          }),
          "token create",
        );

        const beforeRefresh = (
          await db.select().from(userApiTokens).where(eq(userApiTokens.id, created.id)).limit(1)
        )[0];

        // Refresh the token
        const refreshed = must(await caller.tokens.refresh({ id: created.id }), "token refresh");

        // Assert new raw token is different
        expect(refreshed.rawToken).not.toBe(created.rawToken);
        expect(refreshed.prefix).toBe("unc_pat_");
        expect(refreshed.lastFour).toHaveLength(4);

        const afterRefresh = (
          await db.select().from(userApiTokens).where(eq(userApiTokens.id, created.id)).limit(1)
        )[0];

        // Assert hash changed
        expect(afterRefresh?.tokenHash).not.toBe(beforeRefresh?.tokenHash);
        // Assert lastUsedAt was reset
        expect(afterRefresh?.lastUsedAt).toBeNull();
        // Assert revokedAt stayed null
        expect(afterRefresh?.revokedAt).toBeNull();
        // Assert agentId unchanged
        expect(afterRefresh?.agentId).toBe(beforeRefresh?.agentId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("enforces ownership: cannot refresh another user's token", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { caller: caller1, organizationId: org1Id } = await (async () => {
          const { headers, organizationId } = await signUpAndCreateOrganization({
            auth,
            email: "user1@example.com",
            password: "password12345",
            handle: "user1",
            organizationHandle: "org1",
          });
          const ctx = await createTRPCContext(headers);
          return { caller: appRouter.createCaller(ctx), organizationId };
        })();

        const caller2 = await (async () => {
          const { headers } = await signUpAndCreateOrganization({
            auth,
            email: "user2@example.com",
            password: "password12345",
            handle: "user2",
            organizationHandle: "org2",
          });
          const ctx = await createTRPCContext(headers);
          return appRouter.createCaller(ctx);
        })();

        // User 1 creates a token in their project
        const project1 = must(
          await caller1.project.createForAccount({
            accountId: org1Id,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), org1Id, "tok"),
          }),
          "project create",
        );

        const token1 = must(
          await caller1.tokens.create({
            label: "User 1 Token",
            projectId: project1.id,
          }),
          "token create",
        );

        // User 2 tries to refresh User 1's token
        await expect(caller2.tokens.refresh({ id: token1.id })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("revoke", () => {
    it("sets revokedAt, preserves agent row", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller();
        const project = must(
          await caller.project.createForAccount({
            accountId: organizationId,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
          }),
          "project create",
        );

        const created = must(
          await caller.tokens.create({
            label: "Test Token",
            projectId: project.id,
          }),
          "token create",
        );

        const beforeRevoke = (
          await db.select().from(userApiTokens).where(eq(userApiTokens.id, created.id)).limit(1)
        )[0];
        if (!beforeRevoke) throw new Error("token not found");

        const beforeRevokeAgent = (
          await db.select().from(agents).where(eq(agents.id, beforeRevoke.agentId)).limit(1)
        )[0];

        // Revoke the token
        const result = await caller.tokens.revoke({ id: created.id });
        expect(result).toEqual({ ok: true });

        const afterRevoke = (
          await db.select().from(userApiTokens).where(eq(userApiTokens.id, created.id)).limit(1)
        )[0];

        // Assert revokedAt is set
        if (!afterRevoke) throw new Error("token not found after revoke");
        expect(afterRevoke.revokedAt).not.toBeNull();
        expect(afterRevoke.revokedAt).toBeDefined();

        // Assert agent row still exists
        const afterRevokeAgent = (
          await db.select().from(agents).where(eq(agents.id, beforeRevoke.agentId)).limit(1)
        )[0];

        expect(afterRevokeAgent).toBeDefined();
        if (afterRevokeAgent && beforeRevokeAgent) {
          expect(afterRevokeAgent.id).toBe(beforeRevokeAgent.id);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("enforces ownership: cannot revoke another user's token", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { caller: caller1, organizationId: org1Id } = await (async () => {
          const { headers, organizationId } = await signUpAndCreateOrganization({
            auth,
            email: "user1@example.com",
            password: "password12345",
            handle: "user1",
            organizationHandle: "org1",
          });
          const ctx = await createTRPCContext(headers);
          return { caller: appRouter.createCaller(ctx), organizationId };
        })();

        const caller2 = await (async () => {
          const { headers } = await signUpAndCreateOrganization({
            auth,
            email: "user2@example.com",
            password: "password12345",
            handle: "user2",
            organizationHandle: "org2",
          });
          const ctx = await createTRPCContext(headers);
          return appRouter.createCaller(ctx);
        })();

        // User 1 creates a token
        const project1 = must(
          await caller1.project.createForAccount({
            accountId: org1Id,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), org1Id, "tok"),
          }),
          "project create",
        );

        const token1 = must(
          await caller1.tokens.create({
            label: "User 1 Token",
            projectId: project1.id,
          }),
          "token create",
        );

        // User 2 tries to revoke User 1's token
        await expect(caller2.tokens.revoke({ id: token1.id })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("authorization", () => {
    it("create with projectId outside active account throws NOT_FOUND", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const caller1 = await (async () => {
          const { headers, organizationId } = await signUpAndCreateOrganization({
            auth,
            email: "user1@example.com",
            password: "password12345",
            handle: "user1",
            organizationHandle: "org1",
          });
          const ctx = await createTRPCContext(headers);
          return { caller: appRouter.createCaller(ctx), organizationId };
        })();

        // User 1 creates a project
        const project1 = must(
          await caller1.caller.project.createForAccount({
            accountId: caller1.organizationId,
            slug: "proj-1",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(getDb(), caller1.organizationId, "tok"),
          }),
          "project create",
        );

        // Create a different user in a different organization
        const caller2 = await (async () => {
          const { headers, organizationId } = await signUpAndCreateOrganization({
            auth,
            email: "user2@example.com",
            password: "password12345",
            handle: "user2",
            organizationHandle: "org2",
          });
          const ctx = await createTRPCContext(headers);
          return { caller: appRouter.createCaller(ctx), organizationId };
        })();

        // User 2 tries to create a token for User 1's project
        await expect(
          caller2.caller.tokens.create({
            label: "Malicious Token",
            projectId: project1.id,
          }),
        ).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
