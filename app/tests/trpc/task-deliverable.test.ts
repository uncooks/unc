import { installTestCodeTarget } from "../helpers/code-target";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import { updateTaskPolicy } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_CREDENTIAL_MESSAGE } from "@/lib/connection-label";
import { eq } from "drizzle-orm";
import { agents, tasks, projects, workflows } from "@/server/db/schema";
import { appRouter } from "@/server/trpc/router";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";

function buildCtx(db: TestDb, s: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "sess",
        userId: s.userId,
        token: "token",
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describe("task deliverable writes and gates", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let s: ScaffoldResult;
  let caller: ReturnType<typeof appRouter.createCaller>;
  let orchestration: ReturnType<typeof taskOrchestrationRouter.createCaller>;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskStatus: "created" });
    caller = appRouter.createCaller(buildCtx(db, s));
    orchestration = taskOrchestrationRouter.createCaller(buildCtx(db, s));
  });
  afterAll(async () => destroyTestDatabase(pglite));

  it("task.create and createQuick atomically persist answer deliverables", async () => {
    const created = await caller.task.create({
      projectId: s.projectId,
      slug: "answer-create",
      title: "Answer",
      content: "Answer",
      deliverable: "answer",
    });
    expect(created.deliveryCode).toBe("not_required");
    const quick = await caller.task.createQuick({
      projectId: s.projectId,
      brief: "Quick answer",
      workflowId: s.workflowId,
      deliverable: "answer",
    });
    expect(quick.deliveryCode).toBe("not_required");
  });

  it("rejects code creation for a repo-less project without inserting", async () => {
    await db
      .update(projects)
      .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
      .where(eq(projects.id, s.projectId));
    await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);
    const before = await db.select().from(tasks).where(eq(tasks.projectId, s.projectId));
    await expect(
      caller.task.create({
        projectId: s.projectId,
        slug: "repo-less-code",
        title: "Code",
        content: "Code",
        deliverable: "code",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.task.createQuick({
        projectId: s.projectId,
        brief: "Quick code",
        workflowId: s.workflowId,
        deliverable: "code",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await db.select().from(tasks).where(eq(tasks.projectId, s.projectId))).toHaveLength(
      before.length,
    );
    await db
      .update(projects)
      .set({
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
      })
      .where(eq(projects.id, s.projectId));
    await seedProjectGitToken(db, {
      accountId: s.accountId,
      projectId: s.projectId,
      plaintext: "t",
    });
  });

  it("rejects an answer goal in createQuick without inserting", async () => {
    await db.update(workflows).set({ isGoalWorkflow: true }).where(eq(workflows.id, s.workflowId));
    const before = await db.select().from(tasks).where(eq(tasks.projectId, s.projectId));
    await expect(
      caller.task.createQuick({
        projectId: s.projectId,
        brief: "Answer goal",
        workflowId: s.workflowId,
        kind: "goal",
        deliverable: "answer",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await db.select().from(tasks).where(eq(tasks.projectId, s.projectId))).toHaveLength(
      before.length,
    );
    await db.update(workflows).set({ isGoalWorkflow: false }).where(eq(workflows.id, s.workflowId));
  });

  it("edits deliverable only on setup regular tasks, clears code-only settings and keeps validation atomically", async () => {
    await updateTaskPolicy(db, s.taskId, {
      deliveryCode: "required",
      validationEffort: "light",
      runDevServer: true,
      baseBranch: "feature",
    });
    const answer = await caller.task.update({
      projectId: s.projectId,
      taskId: s.taskId,
      deliverable: "answer",
    });
    expect(answer).toMatchObject({
      deliveryCode: "not_required",
      resultRequirement: "optional",
      // Other tasks validate their Result.
      validationEffort: "light",
      runDevServer: false,
      baseBranch: null,
    });

    // Coverage lost while setup is open: the repository is still there, so
    // selecting Code is a connection problem with its repair copy.
    await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);
    await expect(
      caller.task.update({ projectId: s.projectId, taskId: s.taskId, deliverable: "code" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: NO_CREDENTIAL_MESSAGE });
    const [unchanged] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    expect(unchanged?.deliveryCode).toBe("not_required");
    await seedProjectGitToken(db, {
      accountId: s.accountId,
      projectId: s.projectId,
      plaintext: "t",
    });
    await expect(
      caller.task.update({ projectId: s.projectId, taskId: s.taskId, deliverable: "code" }),
    ).resolves.toMatchObject({ deliveryCode: "required" });

    await updateTaskPolicy(db, s.taskId, {
      goalTaskId: s.taskId,
      relatedTaskId: s.taskId,
      deliveryCode: "required",
      resultRequirement: "required",
    });
    await expect(
      caller.task.update({ projectId: s.projectId, taskId: s.taskId, deliverable: "answer" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await updateTaskPolicy(db, s.taskId, { goalTaskId: null, relatedTaskId: null });

    await updateTaskPolicy(db, s.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
    });
    await db.update(agents).set({ state: "unknown", pid: null }).where(eq(agents.taskId, s.taskId));
    await runGuardedTerminalCommand(db, {
      taskId: s.taskId,
      commandId: "deliverable-test-abandon",
      expectedRevision: 1,
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: {
        type: "close",
        fromPhase: "setup",
        closure: { outcome: "abandoned", cause: "user" },
      },
    });
    await expect(
      caller.task.update({ projectId: s.projectId, taskId: s.taskId, deliverable: "answer" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await updateTaskPolicy(db, s.taskId, { kind: "goal" });
    await expect(
      caller.task.update({ projectId: s.projectId, taskId: s.taskId, deliverable: "answer" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("preserves the immutable target PR base across Answer to Code setup edits", async () => {
    const isolated = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(isolated.db, { taskStatus: "created", withWorker: false });
      const { target } = await installTestCodeTarget(isolated.db, fixture.taskId, {
        remoteHeadSha: null,
      });
      await isolated.db
        .update(tasks)
        .set({ codeTarget: { ...target, baseBranch: "release" }, baseBranch: "release" })
        .where(eq(tasks.id, fixture.taskId));
      const targetCaller = appRouter.createCaller(buildCtx(isolated.db, fixture));
      const input = { projectId: fixture.projectId, taskId: fixture.taskId };
      expect(await targetCaller.task.update({ ...input, deliverable: "answer" })).toMatchObject({
        deliveryCode: "not_required",
        baseBranch: "release",
        validationEffort: "off",
        runDevServer: false,
      });
      expect(await targetCaller.task.update({ ...input, deliverable: "code" })).toMatchObject({
        deliveryCode: "required",
        baseBranch: "release",
      });
      await expect(
        targetCaller.task.update({ ...input, baseBranch: "main" }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringMatching(
          /^Task \d+ follows PR branch .+, so its base branch stays release$/,
        ) as string,
      });
      await isolated.db.update(tasks).set({ baseBranch: null }).where(eq(tasks.id, fixture.taskId));
      expect(
        await commitSetupTaskEdit(isolated.db, {
          ...input,
          title: "Keep target base",
          projectSupportsDeliverable: () => true,
        }),
      ).toMatchObject({ baseBranch: "release" });
      await expect(
        commitSetupTaskEdit(isolated.db, {
          ...input,
          baseBranch: "main",
          projectSupportsDeliverable: () => true,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(
          /^Task \d+ follows PR branch .+, so its base branch stays release$/,
        ) as string,
      });
      expect(
        (await isolated.db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]?.baseBranch,
      ).toBe("release");
    } finally {
      await destroyTestDatabase(isolated.pglite);
    }
  });

  it("rejects product edits for provider conversation identity", async () => {
    const isolated = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(isolated.db, { taskStatus: "created" });
      await seedSlackIntegration(isolated.db, fixture);
      await seedSlackTaskChannel(isolated.db, fixture, { channel: "C_PRODUCT", ts: "1" });
      await updateTaskPolicy(isolated.db, fixture.taskId, {
        origin: "channel",
      });
      const isolatedCaller = appRouter.createCaller(buildCtx(isolated.db, fixture));
      await expect(
        isolatedCaller.task.update({
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          deliverable: "answer",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(isolated.pglite);
    }
  });

  it("direct orchestration rejects the dev server on answer tasks", async () => {
    await updateTaskPolicy(db, s.taskId, {
      kind: "regular",
      deliveryCode: "not_required",
      resultRequirement: "optional",
    });
    await expect(
      orchestration.setRunDevServer({
        projectId: s.projectId,
        taskId: s.taskId,
        runDevServer: true,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
