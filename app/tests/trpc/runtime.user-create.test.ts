import { TOOLCHAINS_PREPARING_MAX } from "@/server/runtime/toolchains-install-status";
import * as onboarding from "@/server/onboarding/progress";
import * as signals from "@/server/engine/user-signals";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import {
  runtimes,
  runtimeAuthorityGates,
  runtimeSignalReceiptRetention,
  onboardingProgress,
  projects,
  members,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

describe("runtime Dedicated create + listDedicatedToMe", () => {
  it("creates a Dedicated runtime and excludes Shared rows from the profile", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "alice@example.com",
        password: "password12345",
        handle: "alice",
        organizationHandle: "solo-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // Seed a Shared runtime directly so profile filtering is exercised.
      const acctRuntimeId = ulid();
      await db.insert(runtimes).values({
        id: acctRuntimeId,
        accountId: organizationId,
        name: "org-runtime",
        apiKeyHash: "test-hash",
        status: "disconnected",
        availableAdapters: [],
      });

      // Create a Dedicated runtime via tRPC.
      const toolchain = { tool: "npm:@test/example", version: "1.2.3-rc.1+build.5" };
      const created = await caller.runtime.create({
        name: "rt-mine",
        accountId: organizationId,
        assigneeUserId: userId,
        toolchains: [toolchain],
      });
      expect(created.kind).toBe("dedicated");
      expect(created.name).toBe("rt-mine");
      expect(typeof created.apiKey).toBe("string");

      // DB row check.
      const dbRows = await db.select().from(runtimes).where(eq(runtimes.id, created.id));
      expect(dbRows).toHaveLength(1);
      expect(dbRows[0]?.assigneeUserId).toBe(userId);
      expect(dbRows[0]?.accountId).toBe(organizationId);
      expect(dbRows[0]?.safetyCheckAt).toBeInstanceOf(Date);
      expect(
        await db
          .select()
          .from(runtimeAuthorityGates)
          .where(eq(runtimeAuthorityGates.runtimeId, created.id)),
      ).toEqual([{ runtimeId: created.id }]);
      await expect(
        db
          .select({ completedCount: runtimeSignalReceiptRetention.completedCount })
          .from(runtimeSignalReceiptRetention)
          .where(eq(runtimeSignalReceiptRetention.runtimeId, created.id)),
      ).resolves.toEqual([{ completedCount: 0 }]);

      // The profile returns only the Dedicated runtime.
      const mine = await caller.runtime.listDedicatedToMe();
      expect(mine).toHaveLength(1);
      expect(mine[0]?.id).toBe(created.id);
      expect(mine[0]?.kind).toBe("dedicated");
      expect(mine[0]?.accountId).toBe(organizationId);
      expect(mine[0]?.sealingAccountId).toBe(organizationId);
      expect(mine[0]).toMatchObject({
        toolchains: [toolchain],
        supportsToolchains: false,
        toolchainsCapabilityKnown: false,
        confidential: false,
      });
      await caller.runtime.updateToolchain({
        runtimeId: created.id,
        ...toolchain,
        fromVersion: toolchain.version,
        version: "1.2.3",
      });
      expect((await caller.runtime.listDedicatedToMe())[0]?.toolchains).toEqual([
        { ...toolchain, version: "1.2.3" },
      ]);
      const instanceId = crypto.randomUUID();
      const startedAt = new Date(Date.now() - 10 * 60_000);
      const until = new Date(startedAt.getTime() + TOOLCHAINS_PREPARING_MAX).toISOString();
      await db
        .update(runtimes)
        .set({
          activeInstanceId: instanceId,
          toolchainsInstanceId: instanceId,
          toolchainsInstallRunId: ulid(),
          toolchainsStartedAt: startedAt,
          toolchainsStatus: "preparing",
        })
        .where(eq(runtimes.id, created.id));
      const read = async () => [
        (await caller.runtime.listDedicatedToMe()).find(({ id }) => id === created.id),
        (await caller.runtime.list()).find(({ id }) => id === created.id),
      ];
      for (const runtime of await read()) {
        expect(runtime).toMatchObject({
          socketConnected: false,
          toolchainsStatus: null,
          toolchainsPreparingUntil: null,
        });
      }
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: crypto.randomUUID(),
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, created.id));
      for (const runtime of await read()) {
        expect(runtime).toMatchObject({
          socketConnected: true,
          toolchainsStatus: "preparing",
          toolchainsPreparingUntil: until,
        });
      }
      await db
        .update(runtimes)
        .set({ toolchainsStartedAt: new Date(Date.now() - 12 * 60_000) })
        .where(eq(runtimes.id, created.id));
      for (const runtime of await read()) {
        expect(runtime).toMatchObject({ toolchainsStatus: null, toolchainsPreparingUntil: null });
      }
      expect(
        (await db.select().from(runtimes).where(eq(runtimes.id, created.id)))[0]?.toolchainsStatus,
      ).toBe("preparing");

      // The combined list returns the Shared and assigned runtimes.
      const combined = await caller.runtime.list();
      const ids = combined.map((r) => r.id).sort();
      expect(ids).toEqual([acctRuntimeId, created.id].sort());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns an empty profile list for a user without assignments", async () => {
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

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // A Shared runtime is not listed in the profile.
      await db.insert(runtimes).values({
        id: ulid(),
        accountId: organizationId,
        name: "org-runtime",
        apiKeyHash: "test-hash",
        status: "disconnected",
        availableAdapters: [],
      });

      const mine = await caller.runtime.listDedicatedToMe();
      expect(mine).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("onboarding resource transactions", () => {
  it("merges sparse drafts at Git and Project and returns to runtime setup under the revision fence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "patch-draft@example.com",
        password: "password12345",
        handle: "patch-draft",
        organizationHandle: "patch-draft-org",
      });
      await db.insert(onboardingProgress).values({
        userId: owner.userId,
        accountId: owner.organizationId,
        step: "git",
        sources: { github: true, gitlab: true, pat: true },
      });
      const context = await createTRPCContext(owner.headers);
      context.db = db;
      const caller = appRouter.createCaller(context);
      expect((await caller.bootstrap.status()).progress?.sources).toEqual({
        github: true,
        gitlab: true,
        pat: true,
      });
      await expect(
        caller.bootstrap.save({ revision: 0, sources: { github: true, gitlab: true, pat: false } }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const repo = {
        repoUrl: "https://github.com/acme/patch",
        source: "github" as const,
        integrationId: "installation",
        connectRepository: true,
      };
      const saved = await caller.bootstrap.save({
        revision: 0,
        draft: repo,
        step: "project",
        sources: { github: true, gitlab: false, pat: false },
      });
      expect(saved.sources).toEqual({ github: true, gitlab: false, pat: false });
      expect(saved.draft).toMatchObject({ ...repo, description: "", slug: "" });
      const project = await caller.bootstrap.save({
        revision: saved.revision,
        draft: { slug: "my-project", description: "Project purpose", memoryEnabled: false },
        step: "git",
      });
      expect(project.draft).toMatchObject(repo);
      const next = await caller.bootstrap.save({
        revision: project.revision,
        draft: { repoUrl: "https://github.com/acme/next" },
      });
      expect(next.draft).toEqual({
        ...project.draft,
        repoUrl: "https://github.com/acme/next",
      });
      await expect(
        caller.bootstrap.save({ revision: project.revision, draft: { slug: "stale" } }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      for (const draft of [{ unexpected: true }, { gitToken: "credential" }]) {
        await expect(
          caller.bootstrap.save({ revision: next.revision, draft } as never),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      await expect(
        caller.bootstrap.save({ revision: next.revision, step: "connect" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await caller.bootstrap.status()).progress?.draft).toEqual(next.draft);
      const runtimeStep = await caller.bootstrap.save({ revision: next.revision, step: "runtime" });
      expect(runtimeStep).toMatchObject({ step: "runtime", draft: next.draft });
      await expect(
        caller.bootstrap.save({ revision: runtimeStep.revision, draft: { slug: "invalid-step" } }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await caller.runtime.create({
        name: "patch-runtime",
        onboarding: { revision: runtimeStep.revision },
      });
      const connectStep = (await caller.bootstrap.status()).progress;
      if (!connectStep) throw new Error("Progress missing");
      const gitStep = await caller.bootstrap.save({ revision: connectStep.revision, step: "git" });
      await expect(
        caller.bootstrap.save({ revision: gitStep.revision, step: "runtime" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const resumed = await caller.bootstrap.save({ revision: gitStep.revision, step: "connect" });
      expect(resumed).toMatchObject({
        step: "connect",
        runtimeId: connectStep.runtimeId,
        draft: next.draft,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stores repository metadata without URL credentials, query or fragment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "safe-draft@example.com",
        password: "password12345",
        handle: "safe-draft",
        organizationHandle: "safe-draft-org",
      });
      await db
        .insert(onboardingProgress)
        .values({ userId: owner.userId, accountId: owner.organizationId, step: "project" });
      const context = await createTRPCContext(owner.headers);
      context.db = db;
      const caller = appRouter.createCaller(context);
      const cases = [
        [
          "https://oauth2:glpat-secret@gitlab.com/acme/repo.git?access_token=secret#secret",
          "https://gitlab.com/acme/repo.git",
        ],
        ["https://secret@github.com/acme/repo", "https://github.com/acme/repo"],
        ["https://gitlab.com/acme/repo?private_token=secret", "https://gitlab.com/acme/repo"],
        ["https://oauth2:secret@", ""],
        ["git@github.com:acme/secret", ""],
      ] as const;
      for (const [revision, [repoUrl, expected]] of cases.entries()) {
        await caller.bootstrap.save({ revision, draft: { repoUrl } });
        expect((await caller.bootstrap.status()).progress?.draft.repoUrl).toBe(expected);
        const [row] = await db.select().from(onboardingProgress);
        expect(row?.draft.repoUrl).toBe(expected);
        expect(JSON.stringify(row?.draft)).not.toContain("secret");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("recovers skipped runtime creation from Project with the saved draft", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "recover@example.com",
        password: "password12345",
        handle: "recover",
        organizationHandle: "recover-org",
      });
      await db
        .insert(onboardingProgress)
        .values({ userId: owner.userId, accountId: owner.organizationId, step: "runtime" });
      const context = await createTRPCContext(owner.headers);
      context.db = db;
      const caller = appRouter.createCaller(context);
      await caller.bootstrap.save({ revision: 0, step: "git" });
      await caller.bootstrap.save({ revision: 1, step: "project" });
      const saved = await caller.bootstrap.save({
        revision: 2,
        draft: { repoUrl: "https://github.com/acme/resume", slug: "resume" },
      });
      await expect(caller.bootstrap.save({ revision: 2, step: "runtime" })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const recovered = await caller.bootstrap.save({ revision: saved.revision, step: "connect" });
      expect(recovered).toMatchObject({
        step: "runtime",
        runtimeId: null,
        draft: { repoUrl: "https://github.com/acme/resume", slug: "resume" },
      });
      await caller.runtime.create({
        name: "recovery",
        onboarding: { revision: recovered.revision },
      });
      const connected = (await caller.bootstrap.status()).progress;
      expect(connected).toMatchObject({ step: "connect", draft: recovered.draft });
      if (!connected) throw new Error("Progress missing");
      await expect(
        caller.bootstrap.save({ revision: connected.revision, step: "runtime" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await caller.bootstrap.save({ revision: connected.revision, step: "git" });
      const project = await caller.bootstrap.save({
        revision: connected.revision + 1,
        step: "project",
      });
      expect(project.draft).toEqual(recovered.draft);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("binds progress to its owner and organization and permits terminal Skip", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "owner-org",
      });
      const other = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "other@example.com",
        password: "password12345",
        handle: "other",
        organizationHandle: "other-org",
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: other.organizationId,
        userId: owner.userId,
        role: "owner",
        createdAt: new Date(),
      });
      await db
        .insert(onboardingProgress)
        .values({ userId: owner.userId, accountId: owner.organizationId, step: "runtime" });
      const ownerContext = await createTRPCContext(owner.headers);
      ownerContext.db = db;
      const caller = appRouter.createCaller(ownerContext);
      const otherContext = await createTRPCContext(other.headers);
      otherContext.db = db;
      const otherCaller = appRouter.createCaller(otherContext);
      expect((await otherCaller.bootstrap.status()).progress).toBeNull();
      await expect(otherCaller.bootstrap.save({ revision: 0, step: "git" })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        otherCaller.bootstrap.replaceOnboardingRuntime({ revision: 0 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.runtime.create({
          accountId: other.organizationId,
          name: "wrong-org",
          onboarding: { revision: 0 },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.runtime.create({
          accountId: owner.organizationId,
          assigneeUserId: other.userId,
          name: "wrong-assignee",
          onboarding: { revision: 0 },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.select().from(runtimes)).toEqual([]);
      await caller.runtime.create({ accountId: other.organizationId, name: "settings" });
      expect((await caller.bootstrap.status()).progress).toMatchObject({
        step: "runtime",
        revision: 0,
        runtimeId: null,
      });
      await caller.bootstrap.save({ revision: 0, step: "git" });
      await caller.bootstrap.save({ revision: 1, step: "project" });
      await expect(
        caller.projectRemotes.createOnboarding({
          accountId: other.organizationId,
          slug: "wrong-org",
          revision: 2,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.select().from(projects)).toEqual([]);
      await expect(
        caller.bootstrap.save({ revision: 2, draft: { token: "secret" } } as never),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await caller.bootstrap.save({ revision: 2, complete: true });
      expect((await caller.bootstrap.status()).progress).toBeNull();
      await expect(caller.bootstrap.save({ revision: 3, step: "git" })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("records runtime atomically, refuses stale creation/replacement and retains a published-failure resource", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "setup@example.com",
        password: "password12345",
        handle: "setup",
        organizationHandle: "setup",
      });
      await db
        .insert(onboardingProgress)
        .values({ userId: owner.userId, accountId: owner.organizationId, step: "runtime" });
      const ctx = await createTRPCContext(owner.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await expect(
        caller.runtime.create({ name: "stale", onboarding: { revision: 10 } }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.select().from(runtimes)).toEqual([]);
      const publish = vi
        .spyOn(signals, "publishForRuntime")
        .mockRejectedValueOnce(new Error("publication failed"));
      await expect(
        caller.runtime.create({
          name: "first",
          onboarding: { revision: 0 },
        }),
      ).rejects.toThrow("publication failed");
      publish.mockRestore();
      const progress = (await caller.bootstrap.status()).progress;
      if (!progress?.runtimeId) throw new Error("Runtime progress missing");
      expect(progress).toMatchObject({ step: "connect", revision: 1 });
      expect(
        (await db.select().from(runtimes).where(eq(runtimes.id, progress.runtimeId)))[0],
      ).toMatchObject({ accountId: owner.organizationId, assigneeUserId: owner.userId });
      await expect(
        caller.bootstrap.replaceOnboardingRuntime({
          revision: 1,
          accountId: owner.organizationId,
        } as never),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.bootstrap.replaceOnboardingRuntime({
          revision: 1,
          assigneeUserId: "other",
        } as never),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await pglite.exec(
        `CREATE FUNCTION refuse_onboarding_replacement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'replacement failure'; END; $$; CREATE TRIGGER refuse_onboarding_replacement BEFORE INSERT ON runtimes FOR EACH ROW EXECUTE FUNCTION refuse_onboarding_replacement();`,
      );
      await expect(caller.bootstrap.replaceOnboardingRuntime({ revision: 1 })).rejects.toThrow();
      expect((await caller.bootstrap.status()).progress).toMatchObject({
        runtimeId: progress.runtimeId,
        revision: 1,
      });
      expect(
        await db.select().from(runtimes).where(eq(runtimes.id, progress.runtimeId)),
      ).toHaveLength(1);
      await pglite.exec(
        `DROP TRIGGER refuse_onboarding_replacement ON runtimes; DROP FUNCTION refuse_onboarding_replacement();`,
      );
      const lockOnboarding = onboarding.lockOnboarding;
      const discoveryRace = vi
        .spyOn(onboarding, "lockOnboarding")
        .mockImplementationOnce(async (...args) => ({
          ...(await lockOnboarding(...args)),
          runtimeId: "changed-after-discovery",
        }));
      const replaced = await caller.bootstrap.replaceOnboardingRuntime({ revision: 1 });
      expect(discoveryRace).toHaveBeenCalledTimes(2);
      discoveryRace.mockRestore();
      expect(replaced.id).not.toBe(progress.runtimeId);
      expect(replaced).toMatchObject({
        kind: "dedicated",
        accountId: owner.organizationId,
        assigneeUserId: owner.userId,
      });
      expect(await db.select().from(runtimes).where(eq(runtimes.id, progress.runtimeId))).toEqual(
        [],
      );
      await expect(
        caller.bootstrap.replaceOnboardingRuntime({ revision: 1 }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await db
        .update(runtimes)
        .set({ connectedAt: new Date() })
        .where(eq(runtimes.id, replaced.id));
      await expect(
        caller.bootstrap.replaceOnboardingRuntime({ revision: 2 }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await caller.bootstrap.save({ revision: 2, step: "git" });
      await caller.bootstrap.save({
        revision: 3,
        step: "project",
        draft: { connectRepository: false },
      });
      await expect(
        caller.projectRemotes.createOnboarding({
          accountId: owner.organizationId,
          slug: "stale",
          revision: 3,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.select().from(projects)).toEqual([]);
      const projectPublish = vi
        .spyOn(signals, "publishProjectListChanged")
        .mockRejectedValueOnce(new Error("project publication failed"));
      await expect(
        caller.projectRemotes.createOnboarding({
          accountId: owner.organizationId,
          slug: "done",
          revision: 4,
        }),
      ).rejects.toThrow("project publication failed");
      projectPublish.mockRestore();
      expect(await db.select().from(projects)).toHaveLength(1);
      expect((await caller.bootstrap.status()).progress).toBeNull();
      await expect(caller.bootstrap.save({ revision: 5, step: "git" })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});
