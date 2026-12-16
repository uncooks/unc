import { must } from "../helpers/assert";
import { RUNTIME_PROTOCOL_VERSION, type CommandAckMessage } from "@/server/runtime/protocol";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { RuntimeGitProvider } from "@/server/git/provider";
import { seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { FIXTURE_GIT_ROUTE, seedPinnedGithubCredential } from "../helpers/verified-git-execution";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { checkSelectedBaseBranch } from "@/server/engine/runtime-pinning";
import { sendPinnedTaskFetchRepo, sendTaskFetchRepo } from "@/server/engine/repo-fetch";

vi.mock("@/server/engine/repo-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/repo-fetch")>()),
  sendTaskFetchRepo: vi.fn(),
  sendPinnedTaskFetchRepo: vi.fn(),
}));
vi.mock("@/server/engine/runtime-pinning", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/runtime-pinning")>()),
  checkSelectedBaseBranch: vi.fn(),
}));
vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await importOriginal<typeof import("@/server/runtime/connection")>(),
  );
});
vi.mock("@/server/engine/spawn-repair", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/spawn-repair")>()),
  dispatchQueuedInputAfterCommit: vi.fn(),
}));

const fetch = vi.mocked(sendTaskFetchRepo);
const fetchPinned = vi.mocked(sendPinnedTaskFetchRepo);
const ack: CommandAckMessage = {
  v: RUNTIME_PROTOCOL_VERSION,
  kind: "commandAck",
  commandId: "test",
  accepted: true,
};

import { getAuth } from "@/server/auth/auth";
import {
  agents,
  events,
  pendingAgentInputs,
  projects,
  roles,
  tasks,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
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
): Promise<{ projectId: string; taskId: string; agentId: number }> {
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
          forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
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
  const { runtimeId } = await createTestRuntime(db, { accountId: opts.accountId });
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
  const [agent] = await db
    .insert(agents)
    .values({
      taskId,
      runtimeId,
      roleId: coordRoleId,
      wireName: "coordinator",
      instanceIndex: 1,
      agentConfig: { type: "claude", model: "sonnet" },
      state: "unknown",
      branchName: "goal",
      worktreePath: "/retained/goal",
      ...(opts.repoBacked === false
        ? {}
        : {
            executionProjectId: projectId,
            executionRepo: {
              kind: "git",
              projectId,
              gitProvider: "github",
              repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
              effectiveRepoUrl: FIXTURE_GIT_ROUTE.repoUrl,
              verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner,
              defaultBranch: "main",
              readOnly: false,
            },
          }),
    })
    .returning();
  if (!agent) throw new Error("Missing coordinator");
  return { projectId, taskId, agentId: agent.id };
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

async function expectQueuedSync(db: TestDb, taskId: string, branch: string) {
  const inputs = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId));
  const transcript = (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
    (event) => event.eventType === "UserChat",
  );
  expect(transcript).toHaveLength(1);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]).toMatchObject({
    kind: "git_sync_request",
    triggeringEventId: transcript[0]?.id,
    interruptAfterInput: true,
  });
  expect(inputs[0]?.payload).toContain(`origin/${branch}`);
}

describe("task.amendGoalBase", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    fetch.mockReset().mockResolvedValue(ack);
    fetchPinned.mockReset().mockResolvedValue(ack);
    vi.mocked(checkSelectedBaseBranch).mockReset().mockResolvedValue({ exists: true });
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
        expect(fetch).not.toHaveBeenCalled();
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

      fetch.mockImplementationOnce(async () => {
        expect((await loadTask(db, taskId)).baseBranch).toBe("old-base");
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
        ).toEqual([]);
        return ack;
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

      expect(fetch).toHaveBeenCalledOnce();
      await expectQueuedSync(db, taskId, "feature-x");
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
      const earlierAck = deferred<typeof ack>();
      const earlierStarted = deferred<true>();
      fetch.mockImplementationOnce(() => {
        earlierStarted.resolve(true);
        return earlierAck.promise;
      });

      const earlierRequest = caller.task.amendGoalBase({
        projectId,
        taskId,
        baseBranch: "earlier-base",
      });
      await Promise.race([earlierStarted.promise, earlierRequest]);

      const laterResult = await caller.task.amendGoalBase({
        projectId,
        taskId,
        baseBranch: "later-base",
      });
      expect(laterResult.baseBranch).toBe("later-base");
      expect((await loadTask(db, taskId)).baseBranch).toBe("later-base");

      earlierAck.resolve(ack);
      await expect(earlierRequest).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await loadTask(db, taskId)).baseBranch).toBe("later-base");
      expect(fetch).toHaveBeenCalledTimes(2);
      await expectQueuedSync(db, taskId, "later-base");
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
      await expect(
        caller.task.amendGoalBase({ projectId, taskId, baseBranch: "new-base" }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      expect((await loadTask(db, taskId)).baseBranch).toBe("keep-me");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["fetch", "input refusal", "new generation"])(
    "retains the old base on %s",
    async (stage) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { headers, organizationId, userId } = await setup("agbf@example.com", "agbf");
        const { projectId, taskId, agentId } = await seedTask(db, {
          accountId: organizationId,
          userId,
          kind: "goal",
          baseBranch: "keep-me",
        });
        const caller = appRouter.createCaller(await createTRPCContext(headers));
        if (stage === "fetch") fetch.mockRejectedValueOnce(new Error("fetch failed"));
        else if (stage === "new generation") {
          fetch.mockImplementationOnce(async () => {
            await db.update(agents).set({ executionGeneration: 1 }).where(eq(agents.id, agentId));
            return ack;
          });
        } else {
          await db
            .update(agents)
            .set({ stopReason: "retired", intentionalStopAt: new Date() })
            .where(eq(agents.id, agentId));
        }
        const request = caller.task.amendGoalBase({ projectId, taskId, baseBranch: "new-base" });
        if (stage === "new generation")
          await expect(request).rejects.toMatchObject({ code: "CONFLICT" });
        else
          await expect(request).rejects.toThrow(
            stage === "fetch" ? "fetch failed" : "Coordinator input refused",
          );
        expect((await loadTask(db, taskId)).baseBranch).toBe("keep-me");
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
        ).toEqual([]);
        expect(await db.select().from(events).where(eq(events.taskId, taskId))).not.toContainEqual(
          expect.objectContaining({ eventType: "UserChat" }),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("uses the selected repository's default and exact fetch despite a project default switch", async () => {
    const { db, pglite } = await createTestDatabase();
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    try {
      const {
        headers,
        organizationId: accountId,
        userId,
      } = await setup("agbp@example.com", "agbp");
      const { projectId, taskId, agentId } = await seedTask(db, {
        accountId,
        userId,
        kind: "goal",
        baseBranch: "same-name",
      });
      const remote = await db.transaction(async (tx) => {
        const scope = { projectId, accountId };
        const pinned = await insertProjectRemote(tx, {
          ...scope,
          repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
          forgeRepoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
          state: "attached",
          origin: "https://github.com",
          gitProvider: "github",
          defaultBranch: "pinned-main",
        });
        const other = await insertProjectRemote(tx, {
          ...scope,
          name: "replacement-default",
          repoUrl: "https://github.com/o/elsewhere",
          forgeRepoId: "7",
          state: "attached",
          origin: "https://github.com",
          gitProvider: "github",
          defaultBranch: "other-main",
        });
        await setDefaultProjectRemote(tx, { ...scope, id: other.id });
        return pinned;
      });
      await seedPinnedGithubCredential(db, accountId, [remote]);
      await db.update(tasks).set({ remoteId: remote.id }).where(eq(tasks.id, taskId));
      const ctx = await createTRPCContext(headers);
      const caller = appRouter.createCaller(ctx);
      const input = { projectId, taskId, baseBranch: " ", requestId: crypto.randomUUID() };
      await expect(caller.task.amendGoalBase(input)).resolves.toMatchObject({
        baseBranch: "pinned-main",
      });
      await expect(caller.task.amendGoalBase(input)).resolves.toMatchObject({
        baseBranch: "pinned-main",
      });
      expect((await loadTask(db, taskId)).baseBranch).toBe("pinned-main");
      expect(fetch).not.toHaveBeenCalled();
      expect(fetchPinned).toHaveBeenCalledOnce();
      const [fetchDb, target, request, options] = must(fetchPinned.mock.calls[0], "pinned fetch");
      expect(fetchDb).toBe(db);
      expect(target).toMatchObject({ taskId });
      expect(request).toMatchObject({
        agentId: String(agentId),
        repository: FIXTURE_GIT_ROUTE,
        branch: "pinned-main",
        selected: {
          ref: { accountId, projectId, remoteId: remote.id },
          baseBranch: "same-name",
        },
      });
      expect(typeof options.lockOwners).toBe("function");
      await expectQueuedSync(db, taskId, "pinned-main");
    } finally {
      vi.unstubAllEnvs();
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
      expect(fetch).toHaveBeenCalledTimes(1);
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
      expect(fetch).not.toHaveBeenCalled();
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
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
