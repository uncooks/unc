import { sealTestSecret, seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { members, projects, secrets, users } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

function expectNoProjectCredentials(value: object): void {
  expect(value).not.toHaveProperty("hasGitToken");
  expect(JSON.stringify(value)).not.toContain("synthetic-test-token");
  expect(JSON.stringify(value)).not.toContain("synthetic-replacement-token");
  if ("gitToken" in value && value.gitToken !== null) {
    expect(Object.keys(value.gitToken as object)).toEqual(["last4"]);
  }
  expect(value).not.toHaveProperty("webhookSecret");
}

describe("project.list — cross-org", () => {
  it("returns projects from all accounts the user is a member of", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();

      // Sign up alice and create solo-org (alice is the sole member).
      const {
        headers,
        organizationId: soloOrgId,
        userId: aliceId,
      } = await signUpAndCreateOrganization({
        auth,
        email: "alice@example.com",
        password: "password12345",
        handle: "alice",
        organizationHandle: "solo-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // Create a project in solo-org (active org for this session).
      const proj1 = must(
        await caller.project.createForAccount({
          accountId: soloOrgId,
          slug: "proj-a",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, soloOrgId, "tok"),
        }),
        "proj1",
      );

      // Create multi-org, add alice + bob (two members → not personal).
      const multiOrgId = crypto.randomUUID();
      await seedAccount(db, {
        id: multiOrgId,
        slug: "multi-org",
        createdAt: new Date(),
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: multiOrgId,
        userId: aliceId,
        role: "owner",
        createdAt: new Date(),
      });

      // Insert bob as a second member of multi-org.
      const bobId = crypto.randomUUID();
      await db.insert(users).values({
        id: bobId,
        name: "bob",
        email: "bob@example.com",
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: multiOrgId,
        userId: bobId,
        role: "member",
        createdAt: new Date(),
      });

      // Insert a project in multi-org directly (no active-org switch needed).
      const proj2Id = crypto.randomUUID();
      await db.insert(projects).values({
        id: proj2Id,
        slug: "proj-b",
        accountId: multiOrgId,
        repoUrl: "https://github.com/o/r2",
        defaultBranch: "main",
        gitProvider: "github",
        createdAt: new Date(),
      });
      await seedProjectGitToken(db, {
        accountId: multiOrgId,
        projectId: proj2Id,
        plaintext: "tok",
      });

      // List all projects for alice.
      const list = await caller.project.list();
      expect(list).toHaveLength(2);

      const p1 = list.find((p) => p.id === proj1.id);
      const p2 = list.find((p) => p.id === proj2Id);

      // solo-org: only alice is a member
      expect(p1).toBeDefined();
      expect(p1?.accountId).toBe(soloOrgId);
      expect(p1?.accountSlug).toBe("solo-org");

      // multi-org: alice + bob
      expect(p2).toBeDefined();
      expect(p2?.accountId).toBe(multiOrgId);
      expect(p2?.accountSlug).toBe("multi-org");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not return projects from accounts the user is not a member of", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();

      const { headers, organizationId: aliceOrgId } = await signUpAndCreateOrganization({
        auth,
        email: "alice2@example.com",
        password: "password12345",
        handle: "alice2",
        organizationHandle: "alice-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // Alice's project in her org.
      const proj1 = must(
        await caller.project.createForAccount({
          accountId: aliceOrgId,
          slug: "alice-proj",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, aliceOrgId, "tok"),
        }),
        "alice-proj",
      );

      // A completely separate org with a project — alice is NOT a member.
      const otherOrgId = crypto.randomUUID();
      await seedAccount(db, {
        id: otherOrgId,
        slug: "other-org",
        createdAt: new Date(),
      });
      const otherId = crypto.randomUUID();
      await db.insert(users).values({
        id: otherId,
        name: "other",
        email: "other@example.com",
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: otherOrgId,
        userId: otherId,
        role: "owner",
        createdAt: new Date(),
      });
      const secretProjectId = crypto.randomUUID();
      await db.insert(projects).values({
        id: secretProjectId,
        slug: "other-proj",
        accountId: otherOrgId,
        repoUrl: "https://github.com/o/r3",
        defaultBranch: "main",
        gitProvider: "github",
        createdAt: new Date(),
      });
      await seedProjectGitToken(db, {
        accountId: otherOrgId,
        projectId: secretProjectId,
        plaintext: "tok",
      });

      const list = await caller.project.list();
      expect(list).toHaveLength(1);
      expect(list[0]?.id).toBe(proj1.id);
      expect(list[0]?.accountId).toBe(aliceOrgId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps credentials out of browser project responses", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "projection@example.com",
        password: "password12345",
        handle: "projection",
        organizationHandle: "projection-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const created = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "credential-projection",
          repoUrl: "https://github.com/example/repository",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "synthetic-test-token"),
        }),
        "credential-projection",
      );
      expectNoProjectCredentials(created);
      expect(created.gitToken).toEqual({ last4: "oken" });
      const [stored] = await db.select().from(secrets).where(eq(secrets.scopeId, created.id));
      expect(stored).toMatchObject({
        accountId: organizationId,
        scope: "project",
        name: "git_token",
        last4: "oken",
      });
      expect(stored?.ciphertext).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      expect(JSON.stringify(stored)).not.toContain("synthetic-test-token");

      await db
        .update(projects)
        .set({ webhookSecret: "synthetic-test-webhook-secret" })
        .where(eq(projects.id, created.id));

      const fetched = await caller.project.get({ id: created.id });
      expectNoProjectCredentials(fetched);
      expect(fetched.gitToken).toEqual({ last4: "oken" });

      const listed = must(
        (await caller.project.list()).find((project) => project.id === created.id),
        "listed project",
      );
      expectNoProjectCredentials(listed);

      const updated = must(
        await caller.project.update({
          id: created.id,
          gitToken: await sealTestSecret(db, organizationId, "synthetic-replacement-token"),
        }),
        "updated project",
      );
      expectNoProjectCredentials(updated);
      expect(updated.gitToken).toEqual({ last4: "oken" });
      const [rotated] = await db.select().from(secrets).where(eq(secrets.scopeId, created.id));
      expect(rotated?.ciphertext).not.toBe(stored?.ciphertext);
      expect(JSON.stringify(rotated)).not.toContain("synthetic-replacement-token");

      const repoLess = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "repo-less-projection",
        }),
        "repo-less project",
      );
      expectNoProjectCredentials(repoLess);
      expect(repoLess.gitToken).toBeNull();
      expect((await caller.project.get({ id: repoLess.id })).gitToken).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
