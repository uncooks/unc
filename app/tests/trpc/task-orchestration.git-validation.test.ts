import { defaultProjectRemote } from "@/server/git/project-remotes";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { sealTestSecret } from "../helpers/secrets";
import { sshKeyBinding } from "@/lib/sealed-secret";
/**
 * Coverage for `taskOrchestration.requestValidation`, `gitPush`, and
 * `gitPushWithSshKey` (Cluster F of the task-orchestration audit).
 *
 * `requestValidation` is a thin wrapper over the engine's `requestValidation`
 * (`@/server/engine/validation`) that maps `McpToolError` to
 * `PRECONDITION_FAILED` — mocked here so the tests target the procedure's own
 * guard/error-mapping layer, not validator-dispatch internals.
 *
 * `gitPush` / `gitPushWithSshKey` are similarly thin over
 * `pushCoordinator`/`pushCoordinatorWithSshKey` (`@/server/engine/push`,
 * also mocked here per the same rationale — real push internals are already
 * covered by `tests/engine/git-menu.test.ts`).
 *
 * SECURITY REGRESSION TARGET: unlike every other procedure in
 * `task-orchestration.ts`, `gitPush`/`gitPushWithSshKey` historically called
 * only `getProjectForUser(ctx.db, userId, input.projectId)` — proving
 * membership in *some* project — without ever loading `input.taskId`'s own
 * row and checking `task.projectId === input.projectId`. Since
 * `pushCoordinator`/`pushCoordinatorWithSshKey` resolve the task's *actual*
 * project internally and ignore `input.projectId` entirely, a member of
 * project A could pass a `taskId` belonging to project B (a project they are
 * NOT a member of) and trigger a push of that task's coordinator branch —
 * for `gitPushWithSshKey`, forwarding their own SSH key into a foreign
 * task's push. The cross-project tests below pin the CORRECTED behavior
 * (NOT_FOUND, push never invoked) and require the project-match guard added
 * to `gitPush`/`gitPushWithSshKey` — see the assignment note on this file.
 */
import { validationCredentials } from "../helpers/action-envelope";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { McpToolError } from "@/server/engine/delivery";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import type { TestDb } from "../helpers/db";
import { roles, secrets, tasks } from "@/server/db/schema";

vi.mock("@/server/engine/validation", () => ({
  requestValidation: vi.fn(),
}));

vi.mock("@/server/engine/push", () => ({
  pushCoordinator: vi.fn(),
  pushCoordinatorWithSshKey: vi.fn(),
}));

import { requestValidation as requestValidationEngine } from "@/server/engine/validation";
import { pushCoordinator, pushCoordinatorWithSshKey } from "@/server/engine/push";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(requestValidationEngine).mockReset();
  vi.mocked(pushCoordinator).mockReset();
  vi.mocked(pushCoordinatorWithSshKey).mockReset();
});

function ctxFor(db: TestDb, userId: string, accountId: string) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "t",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "testuser",
        email: "u@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function validationInput(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
  if (!s.worker) throw new Error("validator fixture is missing");
  await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
  return validationCredentials(db, s.taskId, {
    kind: "repository_head",
    commitSha: "test-repository-head",
  });
}

describe("requestValidation", () => {
  it("returns ok + the engine's result on success", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, taskStatus: "running" });
      vi.mocked(requestValidationEngine).mockResolvedValue({
        validationId: "val_1",
        deduped: false,
      });

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const res = await caller.requestValidation({
        projectId: s.projectId,
        taskId: s.taskId,
        kind: "result",
        ...(await validationInput(db, s)),
      });
      expect(res).toMatchObject({ ok: true, validationId: "val_1", deduped: false });
      expect(vi.mocked(requestValidationEngine)).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          taskId: s.taskId,
          kind: "result",
          automatic: false,
          ingress: "browser",
        }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("passes a manual plan pass through with the browser ingress", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, taskStatus: "planning" });
      vi.mocked(requestValidationEngine).mockResolvedValue({
        validationId: "val_plan_1",
        deduped: false,
      });

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const credentials = await validationInput(db, s);
      const res = await caller.requestValidation({
        projectId: s.projectId,
        taskId: s.taskId,
        kind: "plan",
        ...credentials,
      });
      expect(res).toMatchObject({ ok: true, validationId: "val_plan_1" });
      expect(vi.mocked(requestValidationEngine)).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          taskId: s.taskId,
          kind: "plan",
          automatic: false,
          ingress: "browser",
          // The role-based witness reaches the engine's admission check intact.
          renderedRequest: credentials.request,
          requesterUserId: s.userId,
        }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("maps an McpToolError from the engine to PRECONDITION_FAILED", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, taskStatus: "running" });
      vi.mocked(requestValidationEngine).mockRejectedValue(
        new McpToolError("workflow has no validator role"),
      );

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await expect(
        caller.requestValidation({
          projectId: s.projectId,
          taskId: s.taskId,
          kind: "result",
          ...(await validationInput(db, s)),
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "workflow has no validator role",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rethrows a non-McpToolError from the engine as-is (no PRECONDITION_FAILED remap)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, taskStatus: "running" });
      vi.mocked(requestValidationEngine).mockRejectedValue(new Error("db exploded"));

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await expect(
        caller.requestValidation({
          projectId: s.projectId,
          taskId: s.taskId,
          kind: "result",
          ...(await validationInput(db, s)),
        }),
      ).rejects.toThrow(/db exploded/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects with NOT_FOUND for a non-member of the project before the engine is ever called", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, taskStatus: "running" });
      const credentials = await validationInput(db, s);
      const stranger = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2,
        taskSlug: "task-2",
      });

      const caller = taskOrchestrationRouter.createCaller(
        ctxFor(db, stranger.userId, stranger.accountId),
      );
      await expect(
        caller.requestValidation({
          projectId: s.projectId,
          taskId: s.taskId,
          kind: "result",
          ...credentials,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(vi.mocked(requestValidationEngine)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("gitPush", () => {
  it.each([false, true])(
    "forwards the optional request id to pushCoordinator (provided=%s)",
    async (provided) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        vi.mocked(pushCoordinator).mockResolvedValue(undefined);

        const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
        const requestId = provided ? crypto.randomUUID() : undefined;
        const res = await caller.gitPush({
          projectId: s.projectId,
          taskId: s.taskId,
          ...(requestId ? { requestId } : {}),
        });
        expect(res).toEqual({ started: true });
        expect(vi.mocked(pushCoordinator)).toHaveBeenCalledExactlyOnceWith(
          db,
          s.taskId,
          s.userId,
          requestId,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("maps a pushCoordinator failure to INTERNAL_SERVER_ERROR with safe copy", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      vi.mocked(pushCoordinator).mockRejectedValue(new Error("runtime-disconnected"));

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await expect(
        caller.gitPush({ projectId: s.projectId, taskId: s.taskId }),
      ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Push failed" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // SECURITY: see the file-level doc comment. A member of project A must not
  // be able to trigger a push on a task that belongs to a different project
  // (project B) merely by supplying project A's id alongside project B's
  // taskId.
  it("rejects NOT_FOUND for a taskId belonging to a different project than input.projectId, and never pushes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const projA = await scaffoldTask(db, { withWorker: false });
      const projB = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2,
        taskSlug: "task-2",
      });
      vi.mocked(pushCoordinator).mockResolvedValue(undefined);

      const caller = taskOrchestrationRouter.createCaller(
        ctxFor(db, projA.userId, projA.accountId),
      );
      await expect(
        caller.gitPush({ projectId: projA.projectId, taskId: projB.taskId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(vi.mocked(pushCoordinator)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("gitPushWithSshKey", () => {
  it.each([false, true])(
    "forwards the key and optional request id to pushCoordinatorWithSshKey (provided=%s)",
    async (provided) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        vi.mocked(pushCoordinatorWithSshKey).mockResolvedValue(undefined);

        const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
        const storedBefore = await db.select().from(secrets);
        const { envelope } = await sealTestSecret(
          db,
          s.accountId,
          "-----BEGIN KEY-----abc",
          sshKeyBinding("https://github.com/o/r"),
        );
        const remote = await defaultProjectRemote(db, s);
        if (!remote) throw new Error("Missing exact fixture repository");
        const requestId = provided ? crypto.randomUUID() : undefined;
        const res = await caller.gitPushWithSshKey({
          projectId: s.projectId,
          taskId: s.taskId,
          sshPrivateKey: envelope,
          expectedRoute: { remoteId: remote.id, webUrl: remote.repoUrl },
          ...(requestId ? { requestId } : {}),
        });
        expect(res).toEqual({ started: true });
        expect(vi.mocked(pushCoordinatorWithSshKey)).toHaveBeenCalledExactlyOnceWith(
          db,
          s.taskId,
          envelope,
          s.userId,
          requestId,
          { remoteId: remote.id, repoUrl: remote.repoUrl },
        );
        expect(await db.select().from(secrets)).toEqual(storedBefore);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("binds the key to the authorized task pin, not the project default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const repoUrl = "https://gitlab.example.test/group/repository.git";
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          state: "attached",
          name: "second",
          accountId: s.accountId,
          projectId: s.projectId,
          gitProvider: "gitlab",
          repoUrl,
          origin: "https://gitlab.example.test",
          forgeRepoId: "7",
          defaultBranch: "main",
        }),
      );
      await db
        .update(tasks)
        .set({ remoteId: remote.id, baseBranch: "main" })
        .where(eq(tasks.id, s.taskId));
      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const input = {
        projectId: s.projectId,
        taskId: s.taskId,
        expectedRoute: { remoteId: remote.id, webUrl: repoUrl.replace(/\.git$/, "") },
      };
      const wrong = await sealTestSecret(
        db,
        s.accountId,
        "key",
        sshKeyBinding("https://github.com/o/r"),
      );
      await expect(
        caller.gitPushWithSshKey({ ...input, sshPrivateKey: wrong.envelope }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(pushCoordinatorWithSshKey).not.toHaveBeenCalled();

      const correct = await sealTestSecret(db, s.accountId, "key", sshKeyBinding(repoUrl));
      for (const expectedRoute of [
        undefined,
        { ...input.expectedRoute, remoteId: "another" },
        { ...input.expectedRoute, webUrl: "https://gitlab.example.test/group/other" },
      ])
        await expect(
          caller.gitPushWithSshKey({ ...input, expectedRoute, sshPrivateKey: correct.envelope }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        caller.gitPushWithSshKey({ ...input, sshPrivateKey: correct.envelope }),
      ).resolves.toEqual({ started: true });
      expect(pushCoordinatorWithSshKey).toHaveBeenCalledExactlyOnceWith(
        db,
        s.taskId,
        correct.envelope,
        s.userId,
        undefined,
        { remoteId: remote.id, repoUrl },
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // SECURITY: the sharper version of the gitPush cross-project case — the
  // caller's own SSH private key must never reach a push for a task outside
  // the project they authenticated against.
  it("rejects NOT_FOUND for a cross-project taskId and never forwards the ssh key to a push", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const projA = await scaffoldTask(db, { withWorker: false });
      const projB = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2,
        taskSlug: "task-2",
      });
      vi.mocked(pushCoordinatorWithSshKey).mockResolvedValue(undefined);

      const caller = taskOrchestrationRouter.createCaller(
        ctxFor(db, projA.userId, projA.accountId),
      );
      await expect(
        caller.gitPushWithSshKey({
          projectId: projA.projectId,
          taskId: projB.taskId,
          sshPrivateKey: (
            await sealTestSecret(
              db,
              projA.accountId,
              "-----BEGIN KEY-----attacker",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(vi.mocked(pushCoordinatorWithSshKey)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
