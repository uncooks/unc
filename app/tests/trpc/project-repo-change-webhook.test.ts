import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { projectGitRemotes } from "@/server/db/schema";
import { appRouter } from "@/server/trpc/router";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { attachFixtureRepository, signUpAndCreateOrganization } from "../helpers/fixtures";

describe("project settings repository and hook ownership", () => {
  it("only switches the default through remote settings and does not move an installed hook", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId: accountId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "repository-hook-owner@example.test",
        password: "password12345",
        handle: "repository-hook-owner",
        organizationHandle: "repository-hook-account",
      });
      const caller = appRouter.createCaller(await createTRPCContext(headers));
      const { id: projectId } = await caller.projectRemotes.createForAccount({
        accountId,
        slug: "hook-owner",
      });
      const scope = { accountId, projectId };
      const a = await attachFixtureRepository(db, scope, {
        repoUrl: "https://gitlab.example.test/team/a",
        forgeRepoId: "101",
        defaultBranch: "main",
      });
      const b = await attachFixtureRepository(db, scope, {
        repoUrl: "https://gitlab.example.test/team/b",
        forgeRepoId: "102",
        defaultBranch: "main",
        name: "alternate",
      });
      const hook = {
        webhookId: "41",
        webhookCallbackUrl: `https://unc.example.test/api/webhooks/${projectId}/${a.id}`,
        webhookSecret: "opaque-fixture-envelope",
        webhookInstalledGeneration: crypto.randomUUID(),
      };
      await db.update(projectGitRemotes).set(hook).where(eq(projectGitRemotes.id, a.id));
      for (const field of [
        { repoUrl: b.repoUrl },
        { defaultBranch: "release" },
        { gitToken: null },
        { webhookId: null },
      ]) {
        const input = { id: projectId, ...field };
        await expect(caller.project.update(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      const api = caller.projectRemotes;
      const { version } = await api.get(scope);
      await api.setDefault({ ...scope, version, remoteId: b.id });
      await expect(caller.project.get({ id: projectId })).resolves.toMatchObject({
        repoUrl: b.repoUrl,
      });
      const [oldDefault] = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, a.id));
      const [newDefault] = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, b.id));
      expect(oldDefault).toMatchObject({ ...hook, isDefault: false, forgeRepoId: "101" });
      expect(newDefault).toMatchObject({ isDefault: true, forgeRepoId: "102", webhookId: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
