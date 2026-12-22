import { withTaskExecutionPolicy } from "@/lib/task-policy";
/** Explicit runtime selection reaches routing resolution for pinned and unpinned tasks. */
import { describe, expect, it, vi, beforeEach } from "vitest";

import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { projects, roles, workflowRoles, workflows } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { attachFixtureRepository, signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { actionCredentials } from "../helpers/action-envelope";

// Stopped at runtime resolution: this suite is about WHICH runtime is chosen,
// and nothing beyond that point can run without a connected host anyway.
vi.mock("@/server/engine/runtime-pinning", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/runtime-pinning")>(
    "@/server/engine/runtime-pinning",
  );
  return { ...actual, resolveTaskRuntime: vi.fn() };
});

import { resolveTaskRuntime } from "@/server/engine/runtime-pinning";
import { McpToolError } from "@/server/engine/delivery";

beforeEach(() => {
  vi.mocked(resolveTaskRuntime).mockReset();
  vi.mocked(resolveTaskRuntime).mockRejectedValue(new McpToolError("stop after resolution"));
});

async function seedTask(
  db: TestDb,
  opts: { userId: string; accountId: string; pinnedRuntimeId: string | null },
): Promise<{ projectId: string; taskId: string }> {
  const coordRoleId = ulid();
  const workflowId = ulid();
  const projectId = ulid();
  const taskId = ulid();

  await db.insert(projects).values({
    id: projectId,
    // ULIDs minted in the same millisecond share a prefix, and this suite seeds
    // two projects back to back under one account.
    slug: `p-${projectId.slice(-10).toLowerCase()}`,
    accountId: opts.accountId,
  });
  await attachFixtureRepository(
    db,
    { projectId, accountId: opts.accountId },
    { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
  );
  await db.insert(roles).values({
    id: coordRoleId,
    projectId,
    name: "coordinator",
    description: "c",
    systemPrompt: "c",
    agent: { type: "claude", model: "sonnet" },
  });
  await db
    .insert(workflows)
    .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
  await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });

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
      runtimeId: opts.pinnedRuntimeId,
      deliveryCode: "required",
      resultRequirement: "required",
    }),

    receipt: { scope: "project", scopeId: projectId },
  });
  return { projectId, taskId };
}

describe("task.startTask — explicit runtime selection", () => {
  it("forwards the explicit runtime for both pinned and unpinned tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sqr@example.com",
        password: "password12345",
        handle: "sqr",
        organizationHandle: "sqr-org",
      });
      const { runtimeId: pinnedRuntimeId } = await createTestRuntime(db, {
        accountId: organizationId,
        name: "pinned-runtime",
      });
      const { runtimeId: preferredRuntimeId } = await createTestRuntime(db, {
        accountId: organizationId,
        name: "my-preferred-runtime",
      });

      const bound = await seedTask(db, {
        userId,
        accountId: organizationId,
        pinnedRuntimeId,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.startTask({
          ...(await actionCredentials(db, bound.taskId, "start_task", "test-start-queued-1")),
          projectId: bound.projectId,
          taskId: bound.taskId,
          adapterType: "claude",
          model: "sonnet",
          runtimeId: preferredRuntimeId,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(vi.mocked(resolveTaskRuntime)).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: bound.taskId }),
        { explicitRuntimeId: preferredRuntimeId },
      );

      vi.mocked(resolveTaskRuntime).mockClear();
      const unbound = await seedTask(db, {
        userId,
        accountId: organizationId,
        pinnedRuntimeId: null,
      });
      const refusal = await caller.task
        .startTask({
          ...(await actionCredentials(db, unbound.taskId, "start_task", "test-start-queued-2")),
          projectId: unbound.projectId,
          taskId: unbound.taskId,
          adapterType: "claude",
          model: "sonnet",
          runtimeId: preferredRuntimeId,
        })
        .then(
          () => null,
          (e: Error) => e,
        );
      expect(refusal).toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(refusal?.message).toContain("stop after resolution");
      expect(vi.mocked(resolveTaskRuntime)).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: unbound.taskId }),
        { explicitRuntimeId: preferredRuntimeId },
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("forwards the caller's preferred runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "sqr2@example.com",
        password: "password12345",
        handle: "sqr2",
        organizationHandle: "sqr2-org",
      });
      const { runtimeId: preferredRuntimeId } = await createTestRuntime(db, {
        accountId: organizationId,
        name: "my-preferred-runtime",
      });
      const seeded = await seedTask(db, {
        userId,
        accountId: organizationId,
        pinnedRuntimeId: preferredRuntimeId,
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await expect(
        caller.task.startTask({
          ...(await actionCredentials(db, seeded.taskId, "start_task", "test-start-unqueued")),
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          adapterType: "claude",
          model: "sonnet",
          runtimeId: preferredRuntimeId,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(vi.mocked(resolveTaskRuntime)).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: seeded.taskId }),
        { explicitRuntimeId: preferredRuntimeId },
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
