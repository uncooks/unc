import { sealTestSecret, seedRuntimeEnv } from "./helpers/secrets";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { manualSignUp } from "@/server/auth/manual-signup";
import { getDb } from "@/server/db/client";
import {
  accounts,
  agents,
  members,
  projects,
  runtimes,
  secrets,
  sessions,
} from "@/server/db/schema";
import { must } from "./helpers/assert";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "./helpers/db";
import { signInEmail, signUpAndCreateOrganization } from "./helpers/fixtures";

/**
 * Create a tRPC caller for a user who is already signed in to the given org.
 * The second user is signed up fresh, then inserted as a member of `organizationId`
 * with the given role. Their session is updated to point to that org.
 */
async function makeCallerForRole(opts: {
  email: string;
  password: string;
  handle: string;
  organizationId: string;
  role: "admin" | "member";
}) {
  const auth = await getAuth();
  const db = getDb();

  // Public sign-up is closed (disableSignUp: true). Insert user + credentials
  // directly via the manual-signup helper, then sign in.
  await manualSignUp(db, {
    email: opts.email,
    password: opts.password,
    handle: opts.handle,
  });

  const headers = new Headers();
  const signInHeaders = await signInEmail({ auth, email: opts.email, password: opts.password });
  // Copy the session cookie.
  const cookie = signInHeaders.get("cookie");
  if (cookie) headers.set("cookie", cookie);

  const session = await auth.api.getSession({ headers });
  if (!session) throw new Error("no session after sign-in");

  // Add as member of the target org.
  await db.insert(members).values({
    id: crypto.randomUUID(),
    organizationId: opts.organizationId,
    userId: session.user.id,
    role: opts.role,
    createdAt: new Date(),
  });

  // Point session to the org.
  await db
    .update(sessions)
    .set({ activeOrganizationId: opts.organizationId })
    .where(eq(sessions.id, session.session.id));

  const ctx = await createTRPCContext(headers);
  return appRouter.createCaller(ctx);
}

describe("account router — org page", () => {
  it("getBySlug returns data for a member", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "my-org",
      });
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);

      const result = await caller.account.getBySlug({ slug: "my-org" });

      expect(result.id).toBe(organizationId);
      expect(result.slug).toBe("my-org");
      expect(result.myRole).toBe("owner");
      expect(result.memberCount).toBeGreaterThanOrEqual(1);
      expect(result.projectCount).toBeGreaterThanOrEqual(0);
      expect(result.runtimeCount).toBeGreaterThanOrEqual(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("getBySlug throws FORBIDDEN for a non-member", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      // Create the org under one user.
      await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "my-org",
      });

      // Sign up a second user who is NOT a member of my-org.
      await manualSignUp(getDb(), {
        email: "stranger@example.com",
        password: "password12345",
        handle: "stranger",
      });
      const strangerHeaders = await signInEmail({
        auth,
        email: "stranger@example.com",
        password: "password12345",
      });
      const ctx = await createTRPCContext(strangerHeaders);
      const stranger = appRouter.createCaller(ctx);

      await expect(stranger.account.getBySlug({ slug: "my-org" })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("getBySlug throws NOT_FOUND for unknown slug", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "my-org",
      });
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);

      await expect(caller.account.getBySlug({ slug: "no-such-org" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("updateSlug succeeds for owner", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "rename-me",
      });
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);

      const result = await caller.account.updateSlug({
        accountId: organizationId,
        slug: "renamed-org",
      });
      expect(result.slug).toBe("renamed-org");

      // Verify in DB.
      const db = getDb();
      const rows = await db
        .select({ slug: accounts.slug })
        .from(accounts)
        .where(eq(accounts.id, organizationId));
      expect(rows[0]?.slug).toBe("renamed-org");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("updateSlug throws FORBIDDEN for admin", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "locked-org",
      });

      const adminCaller = await makeCallerForRole({
        email: "admin@example.com",
        password: "password12345",
        handle: "admin",
        organizationId,
        role: "admin",
      });

      await expect(
        adminCaller.account.updateSlug({ accountId: organizationId, slug: "hacked-slug" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delete succeeds for owner", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "delete-me",
      });
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);

      const accountRuntime = await caller.runtime.create({
        accountId: organizationId,
        name: "Synthetic account host",
      });
      const dedicatedRuntime = await caller.runtime.create({
        accountId: organizationId,
        assigneeUserId: userId,
        name: "Synthetic Dedicated host",
      });
      for (const runtime of [accountRuntime, dedicatedRuntime]) {
        await seedRuntimeEnv(ctx.db, {
          accountId: organizationId,
          runtimeId: runtime.id,
          env: { SYNTHETIC_KEY: "synthetic-env-value" },
        });
      }

      const result = await caller.account.delete({ accountId: organizationId });
      expect(result.status).toBe("deleted");

      // Org should be gone.
      const db = getDb();
      const rows = await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.id, organizationId));
      expect(rows).toHaveLength(0);
      expect(await db.select().from(runtimes)).toHaveLength(0);
      expect(
        await db.select().from(secrets).where(eq(secrets.accountId, organizationId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delete succeeds when projects have live agents + workflow_roles (cascade order)", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "delete-populated",
      });
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-cascade",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "W",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "workflow",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          workflowId: wf.id,
          slug: "t1",
          title: "t1",
          content: "x",
        }),
        "task",
      );
      const db = getDb();
      await db.insert(agents).values({
        taskId: task.id,
        runtimeId: null,
        roleId: coord.id,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/w",
        branchName: "b",
        wireName: "coord",
        instanceIndex: 1,
      });

      const result = await caller.account.delete({ accountId: organizationId });
      expect(result.status).toBe("deleted");

      const acctRows = await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.id, organizationId));
      expect(acctRows).toHaveLength(0);
      const projectRows = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, project.id));
      expect(projectRows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delete throws FORBIDDEN for admin", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "keep-me",
      });

      const adminCaller = await makeCallerForRole({
        email: "admin@example.com",
        password: "password12345",
        handle: "admin",
        organizationId,
        role: "admin",
      });

      await expect(adminCaller.account.delete({ accountId: organizationId })).rejects.toMatchObject(
        { code: "FORBIDDEN" },
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
