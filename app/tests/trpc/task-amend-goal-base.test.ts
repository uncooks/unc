import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { RuntimeGitProvider } from "@/server/git/provider";
import { seedProjectGitToken } from "../helpers/secrets";
/**
 * Goals B5 (Step S) — `task.amendGoalBase`: post-start base-branch edit for a
 * GOAL task (not created-gated), which rewrites `tasks.baseBranch` and triggers
 * the shared rebase machinery (`requestGitRebase`).
 *  - Goal-only: rejects a regular task.
 *  - Requests a rebase against the proposed base while the persisted task still
 *    has its old base.
 *  - Persists the trimmed base after prefetch and durable input acceptance; failures retain
 *    the old value.
 *
 * `requestGitRebase` requires a connected repository host and a sent or queued
 * coordinator input. These tests mock it to isolate the base write and CAS.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";

// Mock echoes the effective base the real helper would resolve (task override
// ?? project.defaultBranch) so the procedure's returned `baseBranch` is realistic.
const { requestGitRebase } = vi.hoisted(() => ({
  requestGitRebase: vi.fn(
    (
      _db: AppDb,
      opts: {
        task: { id: string; baseBranch: string | null };
        proposedBaseBranch?: string | null;
      },
    ) => Promise.resolve({ baseBranch: opts.proposedBaseBranch ?? "main" }),
  ),
}));
vi.mock("@/server/trpc/routers/task-orchestration", async () => {
  const actual = await vi.importActual<typeof import("@/server/trpc/routers/task-orchestration")>(
    "@/server/trpc/routers/task-orchestration",
  );
  return { ...actual, requestGitRebase };
});

import { getAuth } from "@/server/auth/auth";
import { projects, roles, tasks, workflowRoles, workflows } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

async function seedTask(
  db: TestDb,
  opts: {
    accountId: string;
    userId: string;
    kind: "regular" | "goal";
    status?: string;
    baseBranch?: string | null;
    repoBacked?: boolean;
  },
): Promise<{ projectId: string; taskId: string }> {
  const projectId = ulid();
  await db.insert(projects).values(
    opts.repoBacked === false
      ? { id: projectId, slug: `p-${projectId.slice(0, 8)}`, accountId: opts.accountId }
      : {
          id: projectId,
          slug: `p-${projectId.slice(0, 8)}`,
          accountId: opts.accountId,
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
        },
  );
  if (opts.repoBacked !== false)
    await seedProjectGitToken(db, { accountId: opts.accountId, projectId, plaintext: "t" });
  const coordRoleId = ulid();
  await db.insert(roles).values({
    id: coordRoleId,
    projectId,
    name: "coordinator",
    description: "c",
    systemPrompt: "c",
    agent: { type: "claude", model: "sonnet" },
  });
  const workflowId = ulid();
  await db.insert(workflows).values({
    id: workflowId,
    projectId,
    name: "W",
    coordinatorRoleId: coordRoleId,
    isGoalWorkflow: opts.kind === "goal",
  });
  await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });
  const taskId = ulid();
  const task = withTaskExecutionPolicy({
    id: taskId,
    projectId,
    number: 1,
    kind: opts.kind,
    workflowId,
    slug: "t1",
    title: "T",
    content: "",
    brief: "seed",
    requirePlanApproval: false,
    createdBy: opts.userId,
    baseBranch: opts.baseBranch ?? null,
    deliveryCode: "required",
    resultRequirement: "required",
  }) satisfies typeof tasks.$inferInsert;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy(task),
    commandId: `test:amend-goal-base:${taskId}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: task.projectId },
  });
  const status = opts.status ?? "running";
  if (status !== "created") {
    await installLegacyTaskStatusPreset(db, taskId, status as "running");
  }
  return { projectId, taskId };
}

async function loadTask(db: TestDb, taskId: string) {
  return must((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0], "task row");
}

async function setup(email: string, handle: string) {
  const auth = await getAuth();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email,
    password: "password12345",
    handle,
    organizationHandle: `${handle}-org`,
  });
  return { headers, organizationId, userId };
}

function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("task.amendGoalBase", () => {
  beforeEach(() => {
    requestGitRebase.mockClear();
  });

  it.each(["release", ""])(
    "refuses signed-only proposed base %j before rebase and retains the old base",
    async (baseBranch) => {
      const { db, pglite } = await createTestDatabase();
      const rules = vi
        .spyOn(RuntimeGitProvider.prototype, "branchRules")
        .mockResolvedValue({ requiresSignedCommits: true });
      vi.stubEnv("UNC_E2E_REAL_GIT", "1");
      try {
        const { headers, organizationId, userId } = await setup(
          `signed-${baseBranch || "default"}@example.com`,
          `signed-${baseBranch || "default"}`,
        );
        const { projectId, taskId } = await seedTask(db, {
          accountId: organizationId,
          userId,
          kind: "goal",
          baseBranch: "old-base",
        });
        const caller = appRouter.createCaller(await createTRPCContext(headers));
        await expect(
          caller.task.amendGoalBase({ projectId, taskId, baseBranch }),
        ).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message: `Branch "${baseBranch || "main"}" requires signed commits. unc cannot push to it.`,
        });
        expect(requestGitRebase).not.toHaveBeenCalled();
        expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.baseBranch).toBe(
          "old-base",
        );
      } finally {
        rules.mockRestore();
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("requests the proposed base before persisting its trimmed value", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("agb1@example.com", "agb1");
      const { projectId, taskId } = await seedTask(db, {
        accountId: organizationId,
        userId,
        kind: "goal",
        baseBranch: "old-base",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      requestGitRebase.mockImplementationOnce(async (_db, opts) => {
        expect((await loadTask(db, taskId)).baseBranch).toBe("old-base");
        expect(opts.proposedBaseBranch).toBe("feature-x");
        return { baseBranch: "feature-x" };
      });

      const res = await caller.task.amendGoalBase({
        projectId,
        taskId,
        baseBranch: "  feature-x  ",
      });
      expect(res.rebaseRequested).toBe(true);
      expect(res.baseBranch).toBe("feature-x");

      // Persisted (trimmed).
      const row = await loadTask(db, taskId);
      expect(row.baseBranch).toBe("feature-x");

      // Rebase machinery sees the original task plus the separate proposal.
      expect(requestGitRebase).toHaveBeenCalledTimes(1);
      const call = must(requestGitRebase.mock.calls[0], "rebase call");
      expect(call[1].task.id).toBe(taskId);
      expect(call[1].task.baseBranch).toBe("old-base");
      expect(call[1].proposedBaseBranch).toBe("feature-x");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let an earlier overlapping request overwrite the later persisted base", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("agb9@example.com", "agb9");
      const { projectId, taskId } = await seedTask(db, {
        accountId: organizationId,
        userId,
        kind: "goal",
        baseBranch: "old-base",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const earlierDelivery = deferred<{ baseBranch: string }>();
      const earlierStarted = deferred<true>();

      requestGitRebase.mockImplementation(async (_db, opts) => {
        if (opts.proposedBaseBranch === "earlier-base") {
          earlierStarted.resolve(true);
          return earlierDelivery.promise;
        }
        return { baseBranch: opts.proposedBaseBranch ?? "main" };
      });

      const earlierRequest = caller.task.amendGoalBase({
        projectId,
        taskId,
        baseBranch: "earlier-base",
      });
      await earlierStarted.promise;

      const laterResult = await caller.task.amendGoalBase({
        projectId,
        taskId,
        baseBranch: "later-base",
      });
      expect(laterResult.baseBranch).toBe("later-base");
      expect((await loadTask(db, taskId)).baseBranch).toBe("later-base");

      earlierDelivery.resolve({ baseBranch: "earlier-base" });
      await expect(earlierRequest).rejects.toMatchObject({
        code: "CONFLICT",
        message:
          "Goal base branch changed while the rebase was requested: it is now later-base, not old-base; reload and retry",
      });
      expect((await loadTask(db, taskId)).baseBranch).toBe("later-base");

      expect(requestGitRebase).toHaveBeenCalledTimes(2);
      expect(requestGitRebase.mock.calls.map((call) => call[1].task.baseBranch)).toEqual([
        "old-base",
        "old-base",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains the old base when a repo-less rebase request is rejected", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("agb5@example.com", "agb5");
      const { projectId, taskId } = await seedTask(db, {
        accountId: organizationId,
        userId,
        kind: "goal",
        baseBranch: "keep-me",
        repoBacked: false,
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      requestGitRebase.mockRejectedValueOnce(
        new TRPCError({ code: "PRECONDITION_FAILED", message: "repository required" }),
      );

      await expect(
        caller.task.amendGoalBase({ projectId, taskId, baseBranch: "new-base" }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      expect((await loadTask(db, taskId)).baseBranch).toBe("keep-me");
      expect(requestGitRebase).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ proposedBaseBranch: "new-base" }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["fetch", "agb6@example.com", "agb6"],
    ["delivery", "agb7@example.com", "agb7"],
    ["input refusal", "agb8@example.com", "agb8"],
  ])("retains the old base when runtime %s fails", async (stage, email, handle) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup(email, handle);
      const { projectId, taskId } = await seedTask(db, {
        accountId: organizationId,
        userId,
        kind: "goal",
        baseBranch: "keep-me",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      requestGitRebase.mockRejectedValueOnce(new Error(`${stage} failed`));

      await expect(
        caller.task.amendGoalBase({ projectId, taskId, baseBranch: "new-base" }),
      ).rejects.toThrow(`${stage} failed`);

      expect((await loadTask(db, taskId)).baseBranch).toBe("keep-me");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears the override to null when given a blank baseBranch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("agb2@example.com", "agb2");
      const { projectId, taskId } = await seedTask(db, {
        accountId: organizationId,
        userId,
        kind: "goal",
        baseBranch: "old-base",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const res = await caller.task.amendGoalBase({ projectId, taskId, baseBranch: "   " });
      expect(res.rebaseRequested).toBe(true);

      const row = await loadTask(db, taskId);
      expect(row.baseBranch).toBeNull();
      expect(requestGitRebase).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a regular task (goal-only)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("agb3@example.com", "agb3");
      const { projectId, taskId } = await seedTask(db, {
        accountId: organizationId,
        userId,
        kind: "regular",
        baseBranch: "keep-me",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.amendGoalBase({ projectId, taskId, baseBranch: "nope" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // No write, no rebase.
      const row = await loadTask(db, taskId);
      expect(row.baseBranch).toBe("keep-me");
      expect(requestGitRebase).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a missing task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("agb4@example.com", "agb4");
      const { projectId } = await seedTask(db, { accountId: organizationId, userId, kind: "goal" });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.amendGoalBase({ projectId, taskId: ulid(), baseBranch: "x" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(requestGitRebase).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
