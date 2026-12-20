import { seedAccount, seedTestGitPat } from "../helpers/secrets";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { members, projectGitRemotes, projects, secrets, users } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { attachFixtureRepository, signUpAndCreateOrganization } from "../helpers/fixtures";

function expectNoProjectCredentials(value: object): void {
  for (const key of ["gitToken", "hasGitToken", "webhookSecret", "webhookRegistrarKind"])
    expect(value).not.toHaveProperty(key);
  expect(JSON.stringify(value)).not.toContain("synthetic-test-webhook-secret");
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
        await caller.projectRemotes.createForAccount({
          accountId: soloOrgId,
          slug: "proj-a",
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

        createdAt: new Date(),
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
        await caller.projectRemotes.createForAccount({
          accountId: aliceOrgId,
          slug: "alice-proj",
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

        createdAt: new Date(),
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

      const accountId = organizationId;
      const created = await caller.projectRemotes.createForAccount({
        accountId,
        slug: "credential-projection",
      });
      const repoUrl = "https://github.com/example/repository";
      const remote = await attachFixtureRepository(
        db,
        { accountId, projectId: created.id },
        {
          repoUrl,
          defaultBranch: "main",
          forgeRepoId: "42",
        },
      );
      const integrationId = await seedTestGitPat(db, {
        accountId,
        origin: remote.origin,
        gitProvider: remote.gitProvider,
        projectIds: [created.id],
        repositories: [remote],
      });
      const [stored] = await db.select().from(secrets).where(eq(secrets.scopeId, integrationId));
      expect(stored?.ciphertext).toBeTruthy();
      await db
        .update(projectGitRemotes)
        .set({ webhookSecret: "synthetic-test-webhook-secret" })
        .where(eq(projectGitRemotes.id, remote.id));
      for (const response of [
        await caller.project.get({ id: created.id }),
        must(
          (await caller.project.list()).find(({ id }) => id === created.id),
          "listed project",
        ),
        must((await caller.project.listForAccount({ accountId })).at(0), "project in account"),
        await caller.project.update({ id: created.id, description: "Non-Git setting" }),
      ]) {
        expect(response).toMatchObject({
          repoUrl,
          defaultBranch: "main",
          connection: { ready: true },
        });
        expectNoProjectCredentials(response);
        expect(JSON.stringify(response)).not.toContain(stored?.ciphertext ?? "missing");
      }
      const repoLess = await caller.projectRemotes.createForAccount({
        accountId,
        slug: "repo-less-projection",
      });
      const empty = await caller.project.get({ id: repoLess.id });
      expect(empty).toMatchObject({ repoUrl: null, connection: null });
      expectNoProjectCredentials(empty);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
