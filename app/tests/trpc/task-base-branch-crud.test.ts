import { attachFixtureRepository } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
/**
 * Tests for the custom base-branch input on task.create / task.createQuick /
 * task.update:
 *  - Empty/omitted `baseBranch` freezes the selected repository default.
 *  - A non-empty value persists verbatim (trimmed).
 *  - `task.update`'s baseBranch edit is gated to authoritative phase `setup`,
 *    the same as brief/content.
 */
import { describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { resolveTaskState } from "@/server/task-state/resolve";
import { eq } from "drizzle-orm";
import { tasks } from "@/server/db/schema";

async function setup(email: string, handle: string) {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email,
    password: "password12345",
    handle,
    organizationHandle: `${handle}-org`,
  });
  return { headers, organizationId };
}

describe("task.create — baseBranch normalization", () => {
  it("persists a non-empty baseBranch verbatim (trimmed)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("tbb-c1@example.com", "tbb-c1");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "tbb-c1-p",
        }),
        "project",
      );
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId: project.id },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: project.id,
        plaintext: "tok",
      });

      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t1",
          title: "T",
          content: "c",
          baseBranch: "  feature-base  ",
        }),
        "task",
      );
      expect(task.baseBranch).toBe("feature-base");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the attached default for an empty baseBranch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("tbb-c2@example.com", "tbb-c2");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "tbb-c2-p",
        }),
        "project",
      );
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId: project.id },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: project.id,
        plaintext: "tok",
      });

      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t1",
          title: "T",
          content: "c",
          baseBranch: "",
        }),
        "task",
      );
      expect(task.baseBranch).toBe("main");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("freezes the attached default when baseBranch is omitted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("tbb-c3@example.com", "tbb-c3");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "tbb-c3-p",
        }),
        "project",
      );
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId: project.id },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: project.id,
        plaintext: "tok",
      });

      const task = must(
        await caller.task.create({ projectId: project.id, slug: "t1", title: "T", content: "c" }),
        "task",
      );
      expect(task.baseBranch).toBe("main");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.createQuick — baseBranch normalization", () => {
  it("persists a custom baseBranch and freezes the attached default for empty", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("tbb-q1@example.com", "tbb-q1");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "tbb-q1-p",
        }),
        "project",
      );
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId: project.id },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: project.id,
        plaintext: "tok",
      });
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "C",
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
        "wf",
      );

      const withBranch = must(
        await caller.task.createQuick({
          projectId: project.id,
          brief: "Do the thing",
          workflowId: wf.id,
          baseBranch: "release-v2",
        }),
        "task with branch",
      );
      expect(withBranch.baseBranch).toBe("release-v2");

      const withoutBranch = must(
        await caller.task.createQuick({
          projectId: project.id,
          brief: "Do another thing",
          workflowId: wf.id,
          baseBranch: "",
        }),
        "task without branch",
      );
      expect(withoutBranch.baseBranch).toBe("main");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.update — baseBranch normalization + setup gating", () => {
  it("updates baseBranch while the task is in setup, normalizing empty to null", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("tbb-u1@example.com", "tbb-u1");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "tbb-u1-p",
        }),
        "project",
      );
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId: project.id },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: project.id,
        plaintext: "tok",
      });
      const task = must(
        await caller.task.create({ projectId: project.id, slug: "t1", title: "T", content: "c" }),
        "task",
      );
      expect(task.state.phase).toBe("setup");

      const stamped = async () =>
        must(
          (
            await db.select({ seq: tasks.cardChangeSeq }).from(tasks).where(eq(tasks.id, task.id))
          )[0],
          "task row",
        ).seq ?? 0;
      const updated = await caller.task.update({
        projectId: project.id,
        taskId: task.id,
        baseBranch: "feature-base",
        expectedCardChangeSeq: await stamped(),
      });
      expect(updated.baseBranch).toBe("feature-base");
      // A save that changed the pair reports the card revision it was
      // stamped at; a re-save or another field's edit reports none.
      expect(updated.repositoryPairRevision).toBe(await stamped());
      expect(updated.repositoryPairRevision).not.toBeNull();
      const resaved = await caller.task.update({
        projectId: project.id,
        taskId: task.id,
        baseBranch: "feature-base",
        expectedCardChangeSeq: await stamped(),
      });
      expect(resaved.repositoryPairRevision).toBeNull();
      const retitled = await caller.task.update({
        projectId: project.id,
        taskId: task.id,
        title: "Renamed",
      });
      expect(retitled.repositoryPairRevision).toBeNull();

      const cleared = await caller.task.update({
        projectId: project.id,
        taskId: task.id,
        baseBranch: "",
        expectedCardChangeSeq: await stamped(),
      });
      expect(cleared.baseBranch).toBe("main");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a baseBranch edit once the task has left setup", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("tbb-u2@example.com", "tbb-u2");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.projectRemotes.createForAccount({
          accountId: organizationId,
          slug: "tbb-u2-p",
        }),
        "project",
      );
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId: project.id },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: project.id,
        plaintext: "tok",
      });
      const task = must(
        await caller.task.create({ projectId: project.id, slug: "t1", title: "T", content: "c" }),
        "task",
      );

      const state = await resolveTaskState(db, task.id);
      if (!state) throw new Error("task state missing");
      await runGuardedTerminalCommand(db, {
        taskId: task.id,
        commandId: "base-branch-test-abandon",
        expectedRevision: state.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "setup",
          closure: { outcome: "abandoned", cause: "user" },
        },
      });

      await expect(
        caller.task.update({
          projectId: project.id,
          taskId: task.id,
          baseBranch: "feature-base",
          expectedCardChangeSeq:
            (
              await db.select({ seq: tasks.cardChangeSeq }).from(tasks).where(eq(tasks.id, task.id))
            )[0]?.seq ?? 0,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // Title-only edits remain allowed after setup.
      const stillEditable = await caller.task.update({
        projectId: project.id,
        taskId: task.id,
        title: "New Title",
      });
      expect(stillEditable.title).toBe("New Title");
      expect(stillEditable.baseBranch).toBe("main");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
