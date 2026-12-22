import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedTestGitPat } from "../helpers/secrets";
/** First-start refusal before runtime admission performs no provider I/O. */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import {
  projects,
  roles,
  events,
  members,
  runtimes,
  taskStates,
  workflows,
  workflowRoles,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { attachFixtureRepository, signUpAndCreateOrganization } from "../helpers/fixtures";
import { GitProviderError } from "@/server/git/errors";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { actionCredentials } from "../helpers/action-envelope";

import { resolveTaskRuntime } from "@/server/engine/runtime-pinning";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/engine/runtime-pinning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/runtime-pinning")>();
  return { ...actual, resolveTaskRuntime: vi.fn(actual.resolveTaskRuntime) };
});

vi.mock("@/server/git/remote-credentials", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/git/remote-credentials")>();
  return { ...actual, createSelectedBranchProvider: vi.fn(actual.createSelectedBranchProvider) };
});

import { createSelectedBranchProvider } from "@/server/git/remote-credentials";

beforeEach(() => {
  vi.mocked(createSelectedBranchProvider).mockReset();
});

async function seedStartableTask(
  db: TestDb,
  opts: { userId: string; accountId: string; baseBranch?: string | null },
): Promise<{ projectId: string; taskId: string }> {
  const coordRoleId = ulid();
  const workerRoleId = ulid();
  const workflowId = ulid();
  const projectId = ulid();
  const taskId = ulid();

  await db.insert(projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8)}`,
    accountId: opts.accountId,
  });
  const repository = {
    repoUrl: "https://github.com/o/r",
    forgeRepoId: "123",
    defaultBranch: "main",
  };
  const remote = await attachFixtureRepository(
    db,
    { accountId: opts.accountId, projectId },
    repository,
  );
  await seedTestGitPat(db, {
    accountId: opts.accountId,
    gitProvider: "github",
    origin: "https://github.com",
    projectIds: [projectId],
    repositories: [{ ...repository, repoUrlKey: "github.com/o/r" }],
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
    commandId: `test-create:${taskId}`,
    ingress: "browser",
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId,
      number: 1,
      workflowId,
      slug: "t1",
      title: "T",
      content: "c",
      requirePlanApproval: false,
      createdBy: opts.userId,
      remoteId: remote.id,
      baseBranch: opts.baseBranch ?? repository.defaultBranch,

      deliveryCode: "required",
      resultRequirement: "required",
    }),

    receipt: { scope: "project", scopeId: projectId },
  });

  return { projectId, taskId };
}

describe("task.startTask — custom base branch validation", () => {
  it("refuses a retained first-start dedupe row without browser command metadata", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sbb-replay@example.com",
        password: "password12345",
        handle: "sbb-replay",
        organizationHandle: "sbb-replay-org",
      });
      const { projectId, taskId } = await seedStartableTask(db, {
        userId,
        accountId: organizationId,
      });
      const commandId = "test-first-start-route-replay";
      const [setupRow] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
      if (!setupRow) throw new Error("setup state missing");
      if (!setupRow.lastLifecycleEventId) throw new Error("setup lifecycle missing");
      await db.insert(events).values({
        id: ulid(),
        taskId,
        eventType: "TaskPlanningStarted",
        source: "user",
        payload: { type: "TaskPlanningStarted", cycle: 1 },
        dedupeKey: `task-first-start:${commandId}`,
        lifecycleSubjectKind: "task",
        lifecycleTaskId: taskId,
        previousLifecycleEventId: setupRow.lastLifecycleEventId,
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const exact = {
        projectId,
        taskId,
        adapterType: "claude" as const,
        model: "sonnet",
        action: {
          kind: "start_task" as const,
          ownerKind: "task" as const,
          ownerId: null,
        },
        commandId,
      };
      await expect(caller.task.startTask(exact)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await expect(
        caller.task.startTask({
          ...exact,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses automatic first start on a runtime dedicated to another member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "sbb-actor@example.test",
        password: "password12345",
        handle: "sbb-actor",
        organizationHandle: "sbb-dedicated",
      });
      const creator = "sbb-dedicated-creator";
      const { runtimeId } = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: creator,
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId,
        userId: creator,
        role: "member",
        createdAt: new Date(),
      });
      const { projectId, taskId } = await seedStartableTask(db, {
        userId: creator,
        accountId: organizationId,
      });
      const [dedicated] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      if (!dedicated) throw new Error("dedicated runtime is missing");
      vi.mocked(resolveTaskRuntime).mockResolvedValueOnce(dedicated);
      const ctx = await createTRPCContext(headers);
      ctx.db = db;

      await expect(
        appRouter.createCaller(ctx).task.startTask({
          ...(await actionCredentials(db, taskId, "start_task")),
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(createSelectedBranchProvider).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses missing runtime before checking a custom base branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sbb1@example.com",
        password: "password12345",
        handle: "sbb1",
        organizationHandle: "sbb1-org",
      });
      const { projectId, taskId } = await seedStartableTask(db, {
        userId,
        accountId: organizationId,
        baseBranch: "no-such-branch",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.startTask({
          ...(await actionCredentials(db, taskId, "start_task", "test-first-start-11")),
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(createSelectedBranchProvider).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses setup phase for branch admission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sbb-shadow@example.com",
        password: "password12345",
        handle: "sbb-shadow",
        organizationHandle: "sbb-shadow-org",
      });
      const { projectId, taskId } = await seedStartableTask(db, {
        userId,
        accountId: organizationId,
        baseBranch: "missing-shadow-branch",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      await expect(
        appRouter.createCaller(ctx).task.startTask({
          ...(await actionCredentials(db, taskId, "start_task", "test-first-start-shadow")),
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(createSelectedBranchProvider).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses missing runtime without observing a provider failure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sbb2@example.com",
        password: "password12345",
        handle: "sbb2",
        organizationHandle: "sbb2-org",
      });
      const { projectId, taskId } = await seedStartableTask(db, {
        userId,
        accountId: organizationId,
        baseBranch: "feature-base",
      });

      vi.mocked(createSelectedBranchProvider).mockRejectedValue(
        new GitProviderError("token rejected", 401),
      );

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.startTask({
          ...(await actionCredentials(db, taskId, "start_task", "test-first-start-12")),
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses missing runtime for an existing custom branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sbb3@example.com",
        password: "password12345",
        handle: "sbb3",
        organizationHandle: "sbb3-org",
      });
      const { projectId, taskId } = await seedStartableTask(db, {
        userId,
        accountId: organizationId,
        baseBranch: "feature-base",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.startTask({
          ...(await actionCredentials(db, taskId, "start_task", "test-first-start-13")),
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses missing runtime before reading the pinned default branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sbb4@example.com",
        password: "password12345",
        handle: "sbb4",
        organizationHandle: "sbb4-org",
      });
      const { projectId, taskId } = await seedStartableTask(db, {
        userId,
        accountId: organizationId,
        baseBranch: null,
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.startTask({
          ...(await actionCredentials(db, taskId, "start_task", "test-first-start-14")),
          projectId,
          taskId,
          adapterType: "claude",
          model: "sonnet",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(createSelectedBranchProvider).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
