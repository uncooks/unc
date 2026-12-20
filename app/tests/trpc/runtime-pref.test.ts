import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedProjectGitToken, seedAccount } from "../helpers/secrets";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import {
  accounts,
  members,
  projects,
  runtimes,
  sessions,
  users,
  userProjectRuntimePrefs,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { manualSignUp } from "@/server/auth/manual-signup";
import { getDb } from "@/server/db/client";
import { signInEmail } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";

describe("runtimePref.get / runtimePref.set", () => {
  it.each(["account", "project"] as const)(
    "refuses runtime preference reads and writes during %s deletion",
    async (scope) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers, organizationId } = await signUpAndCreateOrganization({
          auth,
          email: "pref-delete@example.com",
          password: "password12345",
          handle: "prefdelete",
          organizationHandle: "prefdelete",
        });
        const projectId = ulid();
        await db
          .insert(projects)
          .values({ id: projectId, slug: "deleting", accountId: organizationId });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        if (scope === "account")
          await db
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, organizationId));
        else
          await db
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, projectId));
        await expect(caller.runtimePref.get({ projectId })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(
          caller.runtimePref.set({ projectId, runtimeId: "unavailable" }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await db.select().from(userProjectRuntimePrefs)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("returns null when no pref is saved", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "alice@example.com",
        password: "password12345",
        handle: "alice",
        organizationHandle: "alice-org",
      });

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "p1",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const result = await caller.runtimePref.get({ projectId });
      expect(result.runtimeId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("set then get round-trips the runtimeId", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "bob@example.com",
        password: "password12345",
        handle: "bob",
        organizationHandle: "bob-org",
      });

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "p2",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });

      const runtimeId = ulid();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: organizationId,
        name: "test-runtime",
        apiKeyHash: "hash1",
        status: "connected",
        availableAdapters: [],
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await caller.runtimePref.set({ projectId, runtimeId });

      const result = await caller.runtimePref.get({ projectId });
      expect(result.runtimeId).toBe(runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("upsert: second set overwrites the first", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "carol@example.com",
        password: "password12345",
        handle: "carol",
        organizationHandle: "carol-org",
      });

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "p3",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });

      const rtId1 = ulid();
      const rtId2 = ulid();
      for (const [id, name] of [
        [rtId1, "rt-a"],
        [rtId2, "rt-b"],
      ] as const) {
        await db.insert(runtimes).values({
          id,
          accountId: organizationId,
          name,
          apiKeyHash: "hash",
          status: "connected",
          availableAdapters: [],
        });
      }

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await caller.runtimePref.set({ projectId, runtimeId: rtId1 });
      await caller.runtimePref.set({ projectId, runtimeId: rtId2 });

      const result = await caller.runtimePref.get({ projectId });
      expect(result.runtimeId).toBe(rtId2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prefs are isolated per user for the same project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers: headersA, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "dave@example.com",
        password: "password12345",
        handle: "dave",
        organizationHandle: "dave-org",
      });

      // Sign up a second user and add them to the same org
      const globalDb = getDb();
      await manualSignUp(globalDb, {
        email: "eve@example.com",
        password: "password12345",
        handle: "eve",
      });
      const headersB = new Headers();
      const signInHeadersB = await signInEmail({
        auth,
        email: "eve@example.com",
        password: "password12345",
      });
      const cookie = signInHeadersB.get("cookie");
      if (cookie) headersB.set("cookie", cookie);
      const sessionB = await auth.api.getSession({ headers: headersB });
      if (!sessionB) throw new Error("no session for eve");
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId,
        userId: sessionB.user.id,
        role: "member",
        createdAt: new Date(),
      });
      await db
        .update(sessions)
        .set({ activeOrganizationId: organizationId })
        .where(eq(sessions.id, sessionB.session.id));

      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "p4",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });

      const rtIdA = ulid();
      const rtIdB = ulid();
      for (const [id, name] of [
        [rtIdA, "rt-dave"],
        [rtIdB, "rt-eve"],
      ] as const) {
        await db.insert(runtimes).values({
          id,
          accountId: organizationId,
          name,
          apiKeyHash: "hash",
          status: "connected",
          availableAdapters: [],
        });
      }

      const ctxA = await createTRPCContext(headersA);
      ctxA.db = db;
      const callerA = appRouter.createCaller(ctxA);

      const ctxB = await createTRPCContext(headersB);
      ctxB.db = db;
      const callerB = appRouter.createCaller(ctxB);

      await callerA.runtimePref.set({ projectId, runtimeId: rtIdA });
      await callerB.runtimePref.set({ projectId, runtimeId: rtIdB });

      expect((await callerA.runtimePref.get({ projectId })).runtimeId).toBe(rtIdA);
      expect((await callerB.runtimePref.get({ projectId })).runtimeId).toBe(rtIdB);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("eligibility enforcement in spawn procedures", () => {
  it("startTask rejects a runtime from a different org", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "frank@example.com",
        password: "password12345",
        handle: "frank",
        organizationHandle: "frank-org",
      });

      // Another org's runtime
      const otherOrgId = ulid();
      await seedAccount(db, { id: otherOrgId, slug: "other-org", createdAt: new Date() });
      const foreignRuntimeId = ulid();
      await db.insert(runtimes).values({
        id: foreignRuntimeId,
        accountId: otherOrgId,
        name: "foreign-rt",
        apiKeyHash: "hash",
        status: "connected",
        availableAdapters: [],
      });

      // Build a minimal project + workflow + task (created status)
      const coordRoleId = ulid();
      const workerRoleId = ulid();
      const workflowId = ulid();
      const projectId = ulid();
      const taskId = ulid();

      const { roles, workflows, workflowRoles } = await import("@/server/db/schema");
      await db.insert(projects).values({
        id: projectId,
        slug: "p-frank",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "dev",
          description: "d",
          systemPrompt: "d",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);
      await db
        .insert(workflows)
        .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
      await db.insert(workflowRoles).values([
        { workflowId, roleId: coordRoleId },
        { workflowId, roleId: workerRoleId },
      ]);
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId,
          slug: "t1",
          title: "T",
          content: "c",
          requirePlanApproval: false,
          createdBy: userId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "test-first-start-15:create",
        ingress: "browser",

        receipt: { scope: "project", scopeId: projectId },
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.startTask({
          action: { kind: "start_task", ownerKind: "task", ownerId: null },
          commandId: "test-first-start-15",
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
          runtimeId: foreignRuntimeId,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("startTask rejects a user-owned runtime belonging to another user", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "grace@example.com",
        password: "password12345",
        handle: "grace",
        organizationHandle: "grace-org",
      });

      // Another user's personal runtime
      const otherUserId = ulid();
      await db.insert(users).values({ id: otherUserId, name: "other", email: "other@test.local" });
      const otherUserRtId = ulid();
      await db.insert(runtimes).values({
        id: otherUserRtId,
        accountId: organizationId,
        assigneeUserId: otherUserId,
        name: "other-personal-rt",
        apiKeyHash: "hash",
        status: "connected",
        availableAdapters: [],
      });

      const coordRoleId = ulid();
      const workerRoleId = ulid();
      const workflowId = ulid();
      const projectId = ulid();
      const taskId = ulid();

      const { roles, workflows, workflowRoles } = await import("@/server/db/schema");
      await db.insert(projects).values({
        id: projectId,
        slug: "p-grace",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "dev",
          description: "d",
          systemPrompt: "d",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);
      await db
        .insert(workflows)
        .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
      await db.insert(workflowRoles).values([
        { workflowId, roleId: coordRoleId },
        { workflowId, roleId: workerRoleId },
      ]);
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId,
          slug: "t1",
          title: "T",
          content: "c",
          requirePlanApproval: false,
          createdBy: userId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "test-first-start-16:create",
        ingress: "browser",

        receipt: { scope: "project", scopeId: projectId },
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.startTask({
          action: { kind: "start_task", ownerKind: "task", ownerId: null },
          commandId: "test-first-start-16",
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
          runtimeId: otherUserRtId,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("startTask accepts an org-owned runtime from the correct org (runtime not connected → PRECONDITION_FAILED, not FORBIDDEN)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "henry@example.com",
        password: "password12345",
        handle: "henry",
        organizationHandle: "henry-org",
      });

      // Org's own runtime (not socket-connected — will fail with PRECONDITION_FAILED, not FORBIDDEN)
      const ownRtId = ulid();
      await db.insert(runtimes).values({
        id: ownRtId,
        accountId: organizationId,
        name: "own-rt",
        apiKeyHash: "hash",
        status: "connected",
        availableAdapters: [],
      });

      const coordRoleId = ulid();
      const workerRoleId = ulid();
      const workflowId = ulid();
      const projectId = ulid();
      const taskId = ulid();

      const { roles, workflows, workflowRoles } = await import("@/server/db/schema");
      await db.insert(projects).values({
        id: projectId,
        slug: "p-henry",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "coordinator",
          description: "c",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "dev",
          description: "d",
          systemPrompt: "d",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);
      await db
        .insert(workflows)
        .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
      await db.insert(workflowRoles).values([
        { workflowId, roleId: coordRoleId },
        { workflowId, roleId: workerRoleId },
      ]);
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId,
          slug: "t1",
          title: "T",
          content: "c",
          requirePlanApproval: false,
          createdBy: userId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "test-first-start-17:create",
        ingress: "browser",

        receipt: { scope: "project", scopeId: projectId },
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // Eligibility passes (own org's runtime), fails later at PRECONDITION_FAILED for not being socket-connected
      await expect(
        caller.task.startTask({
          action: { kind: "start_task", ownerKind: "task", ownerId: null },
          commandId: "test-first-start-17",
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
          runtimeId: ownRtId,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
