import { sealTestSecret } from "../helpers/secrets";
import { describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { memories, memoryConnections, memoryKinds } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { UNC_KIND_NAME, UNC_SEED_MEMORIES } from "@/server/engine/prompts/unc";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

vi.mock("@/server/git/webhook-setup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/git/webhook-setup")>()),
  setupProjectWebhook: vi.fn(() => Promise.resolve("no_public_origin" as const)),
}));

async function adminCaller() {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: "seed@example.com",
    password: "password12345",
    handle: "seeder",
    organizationHandle: "seed-org",
  });
  const ctx = await createTRPCContext(headers);
  return { caller: appRouter.createCaller(ctx), organizationId };
}

describe("project.create seeds unc kind and guidance memories", () => {
  it("creates the unc kind and every current guidance memory", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "seed-proj",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

      // 1) The unc kind exists.
      const kindRows = await db
        .select()
        .from(memoryKinds)
        .where(and(eq(memoryKinds.projectId, project.id), eq(memoryKinds.name, UNC_KIND_NAME)));
      expect(kindRows).toHaveLength(1);
      const uncKindId = must(kindRows[0], "unc kind row").id;

      // 2) All seeded unc memories exist with their descriptions and visibilities.
      const memRows = await db
        .select()
        .from(memories)
        .where(and(eq(memories.projectId, project.id), eq(memories.kindId, uncKindId)));
      expect(memRows).toHaveLength(UNC_SEED_MEMORIES.length);
      const got = memRows.map((m) => `${m.description}:${String(m.visibility)}`).sort();
      const expected = UNC_SEED_MEMORIES.map(
        (m) => `${m.description}:${String(m.visibility)}`,
      ).sort();
      expect(got).toEqual(expected);
      const wireframes = memRows.find((memory) => memory.description.startsWith("Wireframes —"));
      expect(wireframes).toMatchObject({ visibility: 15, readOnly: false });
      expect(wireframes?.content).toContain("`present_wireframe`");
      expect(wireframes?.content).toContain("canonical JSON and rendered PNG");

      // 3) No connections: seeded memories do not cross-reference each other.
      const memIds = memRows.map((m) => m.id);
      const connRows = await db
        .select()
        .from(memoryConnections)
        .where(inArray(memoryConnections.fromMemory, memIds));
      expect(connRows).toHaveLength(0);

      // 4) memory.list (no kindId) hides unc memories.
      const listed = await caller.memory.list({ projectId: project.id });
      expect(listed.items.every((m) => m.kindName !== UNC_KIND_NAME)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let UI createKind reserve the unc name", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "seed-proj-2",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      await expect(
        caller.memory.createKind({
          projectId: project.id,
          name: UNC_KIND_NAME,
          description: "trying to collide",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let UI deleteKind remove unc", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "seed-proj-3",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const kindRows = await db
        .select()
        .from(memoryKinds)
        .where(and(eq(memoryKinds.projectId, project.id), eq(memoryKinds.name, UNC_KIND_NAME)));
      const uncKindId = must(kindRows[0], "unc kind row").id;
      await expect(
        caller.memory.deleteKind({ projectId: project.id, id: uncKindId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
