import { saveStableBranch } from "../helpers/remote-branch-edit";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { commitGitSync } from "@/server/engine/git-sync-action";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { ulid } from "ulid";
import { updateTaskPolicy } from "../helpers/fixtures";
import { projectRepoSelection } from "@/server/engine/repo";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  accountIntegrations,
  accountIntegrationProjects,
  agents,
  events,
  pendingAgentInputs,
  projects,
  tasks,
} from "@/server/db/schema";
import { checkSelectedBaseBranch } from "@/server/engine/runtime-pinning";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { FIXTURE_GIT_ROUTE, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import { sealTestSecret, unverifiedPat } from "../helpers/secrets";
import { getEnvelopeWithIdentity, putSealedSecret } from "@/server/kbs/secrets-store";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import { requestGitRebase } from "@/server/trpc/routers/task-orchestration";
import { taskRouter } from "@/server/trpc/routers/task";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import * as spawnRepair from "@/server/engine/spawn-repair";
import type { AppDb } from "@/server/db/client";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, { runtimeHasCapability: vi.fn(() => true) });
});
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type !== "ProviderOp" || command.op.type !== "probe") return ack;
      return {
        ...ack,
        result: {
          ok: true,
          value: {
            gitProvider: "github",
            repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
            defaultBranch: "main",
          },
        },
      };
    }),
  };
});
vi.mock("@/server/engine/runtime-pinning", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/runtime-pinning")>()),
  checkSelectedBaseBranch: vi.fn(),
}));
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockClear();
  vi.mocked(checkSelectedBaseBranch).mockReset().mockResolvedValue({ exists: true });
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
});

async function parked(db: AppDb, kind: "regular" | "goal" = "regular") {
  const s = await scaffoldVerifiedGitTask(db, { withWorker: false, taskStatus: "running" });
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await updateTaskPolicy(db, s.taskId, { runtimeId, kind, baseBranch: "old-base" });
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "unknown",
      pid: null,
      stoppedAt: new Date(),
      intentionalStopAt: new Date(),
      stopReason: "idle_ttl",
    })
    .where(eq(agents.id, s.coordinator.id));
  const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, s.projectId));
  if (!task || !project) throw new Error("missing git action owner");
  return { s, task, project, runtimeId };
}

async function pinRepository(db: AppDb, s: ScaffoldResult) {
  const { projectId, accountId } = s;
  const { repoUrl, verifiedOwner } = FIXTURE_GIT_ROUTE;
  const repo = {
    projectId,
    accountId,
    repoUrl,
    gitProvider: verifiedOwner.provider,
    forgeRepoId: verifiedOwner.repositoryId,
    origin: verifiedOwner.forgeOrigin,
  };
  const remote = await db.transaction(async (tx) => {
    const pinned = await insertProjectRemote(tx, {
      ...repo,
      defaultBranch: "main",
      state: "attached",
    });
    const newlyDefault = await insertProjectRemote(tx, {
      ...repo,
      name: "replacement",
      repoUrl: "https://github.com/o/replacement",
      forgeRepoId: "456",
      defaultBranch: "replacement",
      state: "attached",
    });
    await setDefaultProjectRemote(tx, { accountId, projectId, id: newlyDefault.id });
    return pinned;
  });
  const pat = unverifiedPat(accountId);
  const config = { ...pat.config, provider: repo.gitProvider, origin: repo.origin };
  await db.insert(accountIntegrations).values({ ...pat, config });
  await db
    .insert(accountIntegrationProjects)
    .values({ accountId, projectId, accountIntegrationId: pat.id });
  const slot = {
    accountId,
    scope: "account" as const,
    scopeId: pat.id,
    name: SECRET_NAMES.gitPatToken,
  };
  const sealed = await sealTestSecret(db, accountId, "pinned-token");
  await putSealedSecret(db, { ...slot, ...sealed });
  const stored = await getEnvelopeWithIdentity(db, slot);
  if (!stored) throw new Error("Missing GitHub PAT");
  await db
    .update(accountIntegrations)
    .set({
      config: {
        ...config,
        verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
      },
      coverage: [
        {
          repoUrl,
          forgeRepoId: repo.forgeRepoId,
          repoUrlKey: repositoryCoordinates(repoUrl).repoUrlKey,
          verifiedAt: new Date().toISOString(),
        },
      ],
    })
    .where(eq(accountIntegrations.id, pat.id));
  const [task] = await db
    .update(tasks)
    .set({ remoteId: remote.id })
    .where(eq(tasks.id, s.taskId))
    .returning();
  if (!task) throw new Error("Missing pinned task");
  return { task, remote, gitToken: sealed.envelope, patId: pat.id };
}

function ctx(db: AppDb, s: ScaffoldResult) {
  return {
    db,
    session: {
      session: {
        id: "git-parked-session",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "Test",
        email: "parked@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function queuedChat(db: AppDb, s: ScaffoldResult) {
  const [chat] = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
  const [input] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
  expect(chat).toMatchObject({ agentId: s.coordinator.id, source: "user" });
  expect(input).toMatchObject({
    triggeringEventId: chat?.id,
    interruptAfterInput: true,
    dispatchClaimedAt: null,
  });
  return input;
}

describe("git actions for a parked coordinator", () => {
  it("prefetches the pinned repo and durably queues interrupting UserChat without addressing the missing process", async () => {
    const { db, pglite } = await createTestDatabase();
    vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
    try {
      const { s, project } = await parked(db);
      const { task, remote, gitToken } = await pinRepository(db, s);
      await expect(requestGitRebase(db, { project, task, userId: s.userId })).resolves.toEqual({
        baseBranch: "old-base",
      });
      expect(vi.mocked(checkSelectedBaseBranch)).toHaveBeenCalledExactlyOnceWith(
        db,
        expect.objectContaining({
          ref: { accountId: s.accountId, projectId: s.projectId, remoteId: remote.id },
        }),
        { branch: "old-base" },
      );
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toEqual([
        expect.objectContaining({
          type: "FetchRepo",
          agentId: String(s.coordinator.id),
          branch: "old-base",
          gitToken,
          authScheme: "github_token",
          ...FIXTURE_GIT_ROUTE,
        }),
      ]);
      const input = await queuedChat(db, s);
      expect(input?.payload).toContain("origin/old-base");
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0]?.state,
      ).toBe("unknown");
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["before send", false],
    ["after fetch", false],
    ["before send", true],
    ["after fetch", true],
  ] as const)(
    "checks default freshness %s only for blank amendments (blank: %s)",
    async (timing, blank) => {
      const { db, pglite } = await createTestDatabase();
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      try {
        const { s, project, runtimeId } = await parked(db, blank ? "goal" : "regular");
        await connectTestRuntime(db, runtimeId);
        const { remote } = await pinRepository(db, s);
        const [task] = await db
          .update(tasks)
          .set({ baseBranch: "main" })
          .where(eq(tasks.id, s.taskId))
          .returning();
        if (!task) throw new Error("Missing task");
        const opts = {
          project,
          task,
          userId: s.userId,
          requestId: ulid(),
          ...(blank ? { proposedBaseBranch: null } : {}),
        };
        const save = () => saveStableBranch(db, s.userId, remote);
        const sent: string[] = [];
        const expectFetch = (edit: boolean) =>
          vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
            if (edit && timing === "before send") await save();
            const ack = await acceptRuntimeCommand(...args);
            const command = args[1];
            if (command.type !== "FetchRepo" || !command.branch)
              throw new Error("Expected pinned fetch");
            expect(command).toMatchObject(FIXTURE_GIT_ROUTE);
            sent.push(command.branch);
            if (edit && timing === "after fetch") await save();
            return ack;
          });
        expectFetch(true);
        const inputs = () =>
          db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.id));
        const receipts = () =>
          db
            .select()
            .from(events)
            .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserChat")));
        const current = async () =>
          (await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.baseBranch;
        if (blank) {
          await expect(commitGitSync(db, opts)).rejects.toMatchObject({ code: "CONFLICT" });
          expect(sent).toEqual(timing === "before send" ? [] : ["main"]);
          expect(await current()).toBe("main");
          expect(await receipts()).toHaveLength(0);
          expect(await inputs()).toHaveLength(0);
          expectFetch(false);
        }
        const baseBranch = blank ? "stable/v2" : "main";
        for (let i = 0; i < 2; i++)
          await expect(commitGitSync(db, opts)).resolves.toMatchObject({ baseBranch });
        expect(sent).toEqual(
          blank && timing === "after fetch" ? ["main", baseBranch] : [baseBranch],
        );
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, command]) => command.type === "FetchRepo"),
        ).toHaveLength(blank ? 2 : 1);
        expect(await current()).toBe(baseBranch);
        expect(await receipts()).toMatchObject([{ payload: { gitSync: { baseBranch } } }]);
        const queued = await inputs();
        expect(queued).toHaveLength(1);
        expect(queued[0]?.payload).toContain("origin/" + baseBranch);
      } finally {
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["regular", "goal"] as const)(
    "refuses %s sync if the only grant is revoked after fetch",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
      try {
        const { s, project, runtimeId } = await parked(db, kind);
        await connectTestRuntime(db, runtimeId);
        const { task, patId } = await pinRepository(db, s);
        const blank = kind === "goal";
        const sent: string[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          const command = args[1];
          if (command.type !== "FetchRepo" || !command.branch)
            throw new Error("Expected pinned fetch");
          expect(command).toMatchObject(FIXTURE_GIT_ROUTE);
          sent.push(command.branch);
          const removed = await db
            .delete(accountIntegrationProjects)
            .where(
              and(
                eq(accountIntegrationProjects.accountIntegrationId, patId),
                eq(accountIntegrationProjects.projectId, s.projectId),
              ),
            )
            .returning();
          expect(removed).toHaveLength(1);
          return ack;
        });
        await expect(
          commitGitSync(db, {
            project,
            task,
            userId: s.userId,
            ...(blank ? { proposedBaseBranch: null } : {}),
          }),
        ).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message: "Repository access changed; retry the request.",
        });
        expect(sent).toEqual([blank ? "main" : "old-base"]);
        expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.baseBranch).toBe(
          "old-base",
        );
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, task.id), eq(events.eventType, "UserChat"))),
        ).toHaveLength(0);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.id)),
        ).toHaveLength(0);
      } finally {
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("persists an amended goal base after the parked coordinator input is queued", async () => {
    const { db, pglite } = await createTestDatabase();
    const dispatch = vi
      .spyOn(spawnRepair, "dispatchQueuedInputAfterCommit")
      .mockResolvedValue(undefined);
    try {
      const { s, runtimeId } = await parked(db, "goal");
      await connectTestRuntime(db, runtimeId);
      const caller = taskRouter.createCaller(ctx(db, s));
      await expect(
        caller.amendGoalBase({
          projectId: s.projectId,
          taskId: s.taskId,
          baseBranch: " new-base ",
        }),
      ).resolves.toMatchObject({ baseBranch: "new-base" });
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(db, {
        agentId: s.coordinator.id,
        armed: null,
      });
      const input = await queuedChat(db, s);
      expect(input?.payload).toContain("origin/new-base");
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "ProviderOp",
        "FetchRepo",
      ]);
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.baseBranch).toBe(
        "new-base",
      );
    } finally {
      dispatch.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the goal's local branch only while both checkouts share a store", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, task: goal, project } = await parked(db, "goal");
      const [goalie] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!goalie?.branchName || !goalie.runtimeId) throw new Error("Missing local goal checkout");

      const taskId = ulid();
      const child = withTaskExecutionPolicy({
        id: taskId,
        projectId: s.projectId,
        number: 2,
        slug: "goal-child",
        title: "Goal child",
        brief: "Local branch fixture",
        content: "",
        kind: "regular",
        workflowId: s.workflowId,
        createdBy: s.userId,
        goalTaskId: goal.id,
        parentTaskId: goal.id,
        runtimeId: goalie.runtimeId,
        baseBranch: goalie.branchName,
        deliveryCode: "required",
        resultRequirement: "required",
      }) satisfies typeof tasks.$inferInsert;
      await createTaskWithLifecycle(db, {
        task: child,
        commandId: `test:local-git-sync:${taskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: project.id },
      });
      await installLegacyTaskStatusPreset(db, taskId, "running");
      const [coordinator] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: goalie.runtimeId,
          roleId: s.coordinatorRoleId,
          state: "unknown",
          wireName: "coordinator",
          instanceIndex: 1,
          agentConfig: goalie.agentConfig,
          branchName: "goal-child",
          worktreePath: "/retained/child",
          executionProjectId: s.projectId,
          executionRepo: goalie.executionRepo,
          stoppedAt: new Date(),
          intentionalStopAt: new Date(),
          stopReason: "idle_ttl",
        })
        .returning();
      const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      if (!task || !coordinator) throw new Error("Missing local goal child");

      await expect(requestGitRebase(db, { project, task, userId: s.userId })).resolves.toEqual({
        baseBranch: goalie.branchName,
      });
      const input = await queuedChat(db, { ...s, taskId, coordinator });
      expect(input?.payload).toContain(`refs/heads/${goalie.branchName}`);
      expect(input?.payload).not.toContain("origin/");
      expect(vi.mocked(checkSelectedBaseBranch)).not.toHaveBeenCalled();
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();

      const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, goalie.id));
      await expect(requestGitRebase(db, { project, task, userId: s.userId })).rejects.toMatchObject(
        {
          code: "PRECONDITION_FAILED",
        },
      );
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserChat"))),
      ).toHaveLength(1);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the goal base when coordinator input is refused after the prefetch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, runtimeId } = await parked(db, "goal");
      await connectTestRuntime(db, runtimeId);
      await db.update(agents).set({ stopReason: "retired" }).where(eq(agents.id, s.coordinator.id));
      const caller = taskRouter.createCaller(ctx(db, s));
      await expect(
        caller.amendGoalBase({ projectId: s.projectId, taskId: s.taskId, baseBranch: "new-base" }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Coordinator input refused.",
      });
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.baseBranch).toBe(
        "old-base",
      );
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "ProviderOp",
        "FetchRepo",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an Dedicated host in another account before recording coordinator input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, task, project } = await parked(db);
      const { runtimes } = await import("@/server/db/schema");
      const foreign = await scaffoldTask(db);
      await db
        .update(runtimes)
        .set({ accountId: foreign.accountId, assigneeUserId: s.userId })
        .where(eq(runtimes.id, task.runtimeId ?? ""));
      await expect(requestGitRebase(db, { project, task, userId: s.userId })).rejects.toMatchObject(
        { code: "FORBIDDEN" },
      );
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an offline prefetch before recording coordinator input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, task, project } = await parked(db);
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await expect(requestGitRebase(db, { project, task, userId: s.userId })).rejects.toMatchObject(
        { code: "PRECONDITION_FAILED" },
      );
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
