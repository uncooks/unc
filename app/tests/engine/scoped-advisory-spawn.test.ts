import { gitTokenBinding, type SealedEnvelope } from "@/lib/sealed-secret";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  projectLinks,
  projectMembers,
  projects,
  roles,
  runtimes,
  taskEffects,
  taskFollowupCycleOwners,
  tasks,
  users,
} from "@/server/db/schema";
import {
  buildExecutionSpawnGitConfig,
  resolveNewAgentExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import { flushBackgroundWork } from "@/server/engine/background";
import { buildInitialPrompt } from "@/server/engine/lifecycle";
import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { settleExactRuntimeSpawnEffectFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  projectGitEnvelope as envelopeForProject,
  sealTestSecret,
  seedProjectGitToken,
} from "../helpers/secrets";

async function removeFixtureAgents(db: TestDb, taskId: string, agentId?: number): Promise<void> {
  if (agentId === undefined) {
    const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.taskId, taskId));
    for (const row of rows) await removeFixtureAgents(db, taskId, row.id);
    return;
  }
  await db.update(agents).set({ lastLifecycleEventId: null }).where(eq(agents.id, agentId));
  await db.delete(events).where(eq(events.agentId, agentId));
  await db.delete(agents).where(eq(agents.id, agentId));
}

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
    authorityForRuntime: vi.fn((runtimeId: string) => ({
      runtimeId,
      connectionId: "00000000-0000-4000-8000-000000000002",
      activeConnectionSeq: 1,
      assertHeld: () => Promise.resolve(),
      runFenced: <T>(db: TestDb, fn: (tx: import("@/server/task-state/tx").Tx) => Promise<T>) =>
        db.transaction(fn),
    })),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (
        _runtimeId,
        _command,
        _timeoutMs,
        _authority,
        commandId,
        beforeDispatch,
        dispatchFence,
      ) => {
        await beforeDispatch?.();
        await dispatchFence?.(() => {
          /* stands in for the synchronous socket send */
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? "test",
          accepted: true,
        };
      },
    ),
  };
});

vi.mock("@/server/engine/lifecycle", { spy: true });

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { buildCoordinatorInitialPrompt, respawnAgent } from "@/server/engine/lifecycle";
import {
  reopenCompletedTaskForAgent,
  reopenConversationalTaskForAgent,
} from "@/server/engine/review";
import { spawnCoordinatorAndDeliverTask } from "@/server/engine/scheduled-dispatch";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { projectRouter } from "@/server/trpc/routers/project";
import { roleRouter } from "@/server/trpc/routers/role";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { actionCredentials } from "../helpers/action-envelope";
import { TEST_SPAWN_INCARNATION_ID } from "../helpers/runtime-signal";

beforeEach(() => {
  vi.mocked(buildInitialPrompt).mockResolvedValue("scoped-worker-prompt");
  process.env.VITEST = "true";
  vi.mocked(buildCoordinatorInitialPrompt).mockReset().mockResolvedValue("scoped-prompt");
  vi.mocked(sendRuntimeCommand).mockClear();
});

function ctxFor(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
  return {
    db,
    session: {
      session: {
        id: "scoped-spawn-session",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "t",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "testuser",
        email: "spawn@example.test",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

function runtimeFor(db: TestDb, accountId: string) {
  return createTestRuntime(db, {
    accountId,
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "opus" },
          { efforts: [], id: "sonnet" },
        ],
      },
    ],
  });
}

async function targetFor(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  roleId: string,
  slug: string,
  repo = true,
) {
  const id = ulid();
  await db.insert(projects).values({
    id,
    accountId: s.accountId,
    slug,
    ...(repo
      ? {
          repoUrl: `https://github.com/target/${slug}`,
          defaultBranch: `${slug}-main`,
          gitProvider: "github" as const,
        }
      : {}),
  });
  if (repo)
    await seedProjectGitToken(db, {
      accountId: s.accountId,
      projectId: id,
      plaintext: `${slug}-token`,
    });
  await db.insert(projectLinks).values({
    id: ulid(),
    accountId: s.accountId,
    sourceProjectId: s.projectId,
    targetProjectId: id,
  });
  await db.update(roles).set({ scopeProjectId: id }).where(eq(roles.id, roleId));
  return id;
}

interface SpawnLike {
  gitConfig?: {
    repoUrl: string;
    gitToken?: SealedEnvelope | null;
    worktree: { type: string; parentBranch?: string };
  } | null;
}

async function expectDetachedTarget(db: TestDb, call: SpawnLike | undefined, slug: string) {
  const [target] = await db.select().from(projects).where(eq(projects.slug, slug));
  expect(call?.gitConfig).toMatchObject({
    authScheme: (await envelopeForProject(db, target?.id ?? "")) == null ? null : "github_token",
    repoUrl: `https://github.com/target/${slug}`,
    gitToken: await envelopeForProject(db, target?.id ?? ""),
    worktree: { type: "Detached", parentBranch: `${slug}-main` },
  });
  expect(call?.gitConfig).not.toMatchObject({ worktree: { type: "Branch" } });
}

function lastSpawnCommand() {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map(([, command]) => command)
    .filter((command) => command.type === "SpawnAgent")
    .at(-1);
}

async function startFixture(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  runtimeId: string,
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
  const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  const [role] = await db.select().from(roles).where(eq(roles.id, s.coordinatorRoleId));
  if (!task || !project || !role) throw new Error("missing first-start owner");
  const result = await spawnCoordinatorAndDeliverTask(db, {
    task,
    project,
    coordinatorRoleId: role.id,
    rt: { id: runtimeId },
    spawnConfig: role.agent,
    autoResumeOnQuota: project.autoResumeOnQuota,
    action: { commandId: `scoped-first-start:${s.taskId}` },
    ingress: "browser",
    existingAgent: coordinator,
  });
  await flushBackgroundWork();
  return result;
}

describe("scoped advisory execution selection", () => {
  it("preserves ordinary host branches and repo-less scratch for unscoped roles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const repo = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      const repoRuntime = await runtimeFor(db, repo.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, repoRuntime.runtimeId));
      await connectTestRuntime(db, repoRuntime.runtimeId);
      await taskOrchestrationRouter.createCaller(ctxFor(db, repo)).spawnCoordinator({
        ...(await actionCredentials(db, repo.taskId, "start_task", "test-first-start-2")),
        projectId: repo.projectId,
        taskId: repo.taskId,
        adapterType: "claude",
        model: "opus",
      });
      await flushBackgroundWork();
      expect(lastSpawnCommand()?.gitConfig).toMatchObject({
        repoUrl: "https://github.com/o/r",
        worktree: { type: "Branch", parentBranch: "main" },
      });

      const scratch = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
        taskNumber: 2,
        taskSlug: "unscoped-scratch",
      });
      await db
        .update(projects)
        .set({
          repoUrl: null,
          defaultBranch: null,
          gitProvider: null,
        })
        .where(eq(projects.id, scratch.projectId));
      await deleteSecrets(db, "project", scratch.projectId, [SECRET_NAMES.gitToken]);
      const scratchRuntime = await runtimeFor(db, scratch.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, scratchRuntime.runtimeId));
      await connectTestRuntime(db, scratchRuntime.runtimeId);
      vi.mocked(sendRuntimeCommand).mockClear();
      await taskOrchestrationRouter.createCaller(ctxFor(db, scratch)).spawnCoordinator({
        ...(await actionCredentials(db, scratch.taskId, "start_task", "test-first-start-3")),
        projectId: scratch.projectId,
        taskId: scratch.taskId,
        adapterType: "claude",
        model: "opus",
      });
      await flushBackgroundWork();
      expect(lastSpawnCommand()).toBeDefined();
      expect(lastSpawnCommand()?.gitConfig ?? null).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("manual initial spawn uses a branchless detached target while host identity remains on the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      await targetFor(db, s, s.coordinatorRoleId, "manual-target");
      await removeFixtureAgents(db, s.taskId, s.coordinator.id);
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      const caller = taskOrchestrationRouter.createCaller(ctxFor(db, s));
      await caller.spawnCoordinator({
        ...(await actionCredentials(db, s.taskId, "start_task", "test-first-start-4")),
        projectId: s.projectId,
        taskId: s.taskId,
        adapterType: "claude",
        model: "opus",
      });

      await flushBackgroundWork();
      await expectDetachedTarget(db, lastSpawnCommand(), "manual-target");
      const [agent] = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(agent?.branchName).toBe("");
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.projectId).toBe(s.projectId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the execution project override, then global git email, then login email", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const targetId = await targetFor(db, s, s.coordinatorRoleId, "identity-target");
      await db.insert(projectMembers).values([
        {
          id: ulid(),
          accountId: s.accountId,
          projectId: s.projectId,
          userId: s.userId,
          gitEmail: "host@example.com",
          inDirectory: false,
        },
        {
          id: ulid(),
          accountId: s.accountId,
          projectId: targetId,
          userId: s.userId,
          gitEmail: "execution@example.com",
          inDirectory: false,
        },
      ]);
      const [user] = await db
        .update(users)
        .set({ gitEmail: "global@example.com" })
        .where(eq(users.id, s.userId))
        .returning();
      if (!user) throw new Error("Missing task creator");
      const target = await resolveNewAgentExecutionTarget(
        db,
        s.projectId,
        s.coordinatorRoleId,
        "not_required",
      );
      expect(target.project.id).toBe(targetId);
      const gitConfig = (gitEmail: string | null) =>
        buildExecutionSpawnGitConfig(db, target, {
          worktree: (repo) => ({ type: "Detached", parentBranch: repo.defaultBranch }),
          user: { ...user, gitEmail },
          wireName: s.coordinator.wireName,
        });

      expect((await gitConfig(user.gitEmail))?.userEmail).toBe("execution@example.com");
      await db.delete(projectMembers).where(eq(projectMembers.projectId, targetId));
      expect((await gitConfig(user.gitEmail))?.userEmail).toBe("global@example.com");
      expect((await gitConfig(null))?.userEmail).toBe(user.email.toLowerCase());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("scheduled spawn uses the scoped target and pins by the execution repo, not the repo-less host", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      await removeFixtureAgents(db, s.taskId, s.coordinator.id);
      await db
        .update(projects)
        .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
        .where(eq(projects.id, s.projectId));
      await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);
      await targetFor(db, s, s.coordinatorRoleId, "scheduled-target");
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      await startFixture(db, s, runtimeId);

      await expectDetachedTarget(db, lastSpawnCommand(), "scheduled-target");
      const [agent] = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(agent?.branchName).toBe("");
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.runtimeId).toBe(runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("pre-created workflow workers capture their scope before lazy first activation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      if (!s.worker) throw new Error("worker missing");
      await removeFixtureAgents(db, s.taskId);
      await targetFor(db, s, s.workerRoleId, "precreated-target");
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      await startFixture(db, s, runtimeId);
      const [worker] = await db.select().from(agents).where(eq(agents.roleId, s.workerRoleId));
      if (!worker) throw new Error("pre-created worker missing");
      vi.mocked(sendRuntimeCommand).mockClear();
      await respawnAgent(db, worker.id);

      await flushBackgroundWork();
      await expectDetachedTarget(db, lastSpawnCommand(), "precreated-target");
      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after?.branchName).toBe("");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a scoped repo-less target uses scratch even when the host has a repository", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      await removeFixtureAgents(db, s.taskId, s.coordinator.id);
      await targetFor(db, s, s.coordinatorRoleId, "scratch-target", false);
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      await startFixture(db, s, runtimeId);

      expect(lastSpawnCommand()?.gitConfig ?? null).toBeNull();
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.runtimeId).toBe(runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ordinary respawn preserves the immutable target snapshot after a role edit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      await removeFixtureAgents(db, s.taskId, s.coordinator.id);
      await targetFor(db, s, s.coordinatorRoleId, "snapshot-a");
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await startFixture(db, s, runtimeId);
      const [agent] = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      if (!agent) throw new Error("coordinator missing");

      const [firstStart] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.agentId, String(agent.id)));
      if (!firstStart?.spawnIncarnationId || firstStart.executionGeneration === null)
        throw new Error("first start missing");
      expect(
        await settleExactRuntimeSpawnEffectFromEvidence(db, firstStart.id, {
          runtimeId,
          agentId: agent.id,
          executionGeneration: firstStart.executionGeneration,
          spawnIncarnationId: firstStart.spawnIncarnationId,
        }),
      ).toBe(true);
      await targetFor(db, s, s.coordinatorRoleId, "snapshot-b");
      await db.update(agents).set({ state: "unknown", pid: null }).where(eq(agents.id, agent.id));
      vi.mocked(sendRuntimeCommand).mockClear();
      await respawnAgent(db, agent.id);

      await flushBackgroundWork();
      await expectDetachedTarget(db, lastSpawnCommand(), "snapshot-a");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defensive null-snapshot fallback pins the legacy row to its host, never the current role scope", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        coordinatorState: "unknown",
      });
      await targetFor(db, s, s.coordinatorRoleId, "later-role-scope");
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({
          runtimeId,
          executionRepo: null,
          executionProjectId: null,
        })
        .where(eq(agents.id, s.coordinator.id));

      await respawnAgent(db, s.coordinator.id);

      expect(lastSpawnCommand()).toMatchObject({
        gitConfig: {
          repoUrl: "https://github.com/o/r",
          worktree: { type: "Branch", parentBranch: "main" },
        },
      });
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent?.executionProjectId).toBe(s.projectId);
      expect(agent?.executionRepo).toMatchObject({ projectId: s.projectId, readOnly: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["finite", "conversational"] as const)(
    "%s closed legacy target does not respawn without a canonical follow-up owner",
    async (lifecycle) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "created",
          coordinatorState: "unknown",
        });
        if (lifecycle === "conversational") {
          await updateTaskPolicy(db, s.taskId, {
            deliveryCode: "not_required",
            resultRequirement: "optional",
            kind: "collab",
          });
        }
        await removeFixtureAgents(db, s.taskId, s.coordinator.id);
        await targetFor(db, s, s.coordinatorRoleId, `reopen-${lifecycle}`);
        const { runtimeId } = await runtimeFor(db, s.accountId);
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: "00000000-0000-4000-8000-000000000002",
            activeConnectionSeq: 1,
          })
          .where(eq(runtimes.id, runtimeId));
        await connectTestRuntime(db, runtimeId);
        await startFixture(db, s, runtimeId);
        const [spawned] = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
        if (!spawned) throw new Error("coordinator missing");
        await claimTaskCloseTransition(db, s.taskId, {
          status: "completed",
          cause: "agent",
          commandId: `test:close:${s.taskId}`,
          ingress: "scheduler",
        });
        await cleanupTaskWorktrees(db, s.taskId, null);
        await db
          .update(agents)
          .set({ sessionId: "resume-session" })
          .where(eq(agents.id, spawned.id));
        vi.mocked(sendRuntimeCommand).mockClear();
        const fresh = (await db.select().from(agents).where(eq(agents.id, spawned.id)))[0];
        if (!fresh) throw new Error("coordinator missing after setup");

        const result =
          lifecycle === "conversational"
            ? await reopenConversationalTaskForAgent(db, s.taskId, fresh, {
                userId: s.userId,
                source: "user",
              })
            : await reopenCompletedTaskForAgent(db, s.taskId, fresh, {
                userId: s.userId,
                source: "user",
              });

        if (lifecycle === "conversational") {
          expect(result).toEqual({ reopened: false, respawned: false });
        } else {
          expect(result).toMatchObject({
            outcome: "blocked_pending_disposition",
            reopened: false,
          });
        }
        expect(lastSpawnCommand()).toBeUndefined();
        const owners = await db
          .select()
          .from(taskFollowupCycleOwners)
          .where(eq(taskFollowupCycleOwners.taskId, s.taskId));
        expect(owners).toHaveLength(0);
        const [after] = await db.select().from(agents).where(eq(agents.id, spawned.id));
        expect(after?.branchName).toBe("");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("fences a brand-new row when target resolution wins before link revocation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      const targetId = await targetFor(db, s, s.coordinatorRoleId, "race-target");
      await removeFixtureAgents(db, s.taskId, s.coordinator.id);
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      vi.mocked(buildCoordinatorInitialPrompt).mockImplementationOnce(async () => {
        await db.delete(projectLinks).where(eq(projectLinks.targetProjectId, targetId));
        return "scoped-prompt";
      });
      await startFixture(db, s, runtimeId);

      const [agent] = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(agent?.state).toBe("errored");
      expect(agent?.errorType).toBe("execution_repo_invalidated");
      expect(agent?.stopReason).toBe("execution_repo_invalidated");
      const commandTypes = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => command.type);
      expect(commandTypes).toContain("StopAgent");
      expect(commandTypes).toContain("RemoveWorktree");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("post-ack revalidation also fences repository identity changed before row creation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      const targetId = await targetFor(db, s, s.coordinatorRoleId, "identity-race");
      await removeFixtureAgents(db, s.taskId, s.coordinator.id);
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      vi.mocked(buildCoordinatorInitialPrompt).mockImplementationOnce(async () => {
        await db
          .update(projects)
          .set({ repoUrl: "https://gitlab.com/target/moved" })
          .where(eq(projects.id, targetId));
        return "scoped-prompt";
      });

      await expect(startFixture(db, s, runtimeId)).resolves.toMatchObject({
        spawned: true,
      });
      const [agent] = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(agent).toMatchObject({ state: "errored", errorType: null });
      const [spawn] = await db.select().from(taskEffects);
      expect(spawn).toMatchObject({ effectKind: "runtime_spawn", state: "dead" });
      expect(spawn?.lastError).toBe("Internal server error");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an invalidated agent stopped until manual fresh-reset after link restore and repo change", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        coordinatorState: "idle",
      });
      const targetId = await targetFor(db, s, s.coordinatorRoleId, "recover-target");
      await db
        .update(members)
        .set({ role: "owner" })
        .where(eq(members.organizationId, s.accountId));
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(agents)
        .set({
          runtimeId,
          sessionId: "stale-target-session",
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .where(eq(agents.id, s.coordinator.id));
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db.execute(sql`alter table agents add column if not exists execution_repo jsonb`);
      await db.execute(sql`alter table agents add column if not exists execution_project_id text`);
      await db.execute(sql`
        update agents set execution_repo = ${JSON.stringify({
          kind: "git",
          projectId: targetId,
          repoUrl: "https://github.com/target/recover-target",
          defaultBranch: "recover-target-main",
          gitProvider: "github",
          readOnly: true,
        })}::jsonb, execution_project_id = ${targetId} where id = ${s.coordinator.id}
      `);
      const projectCaller = projectRouter.createCaller(ctxFor(db, s));
      await projectCaller.removeLink({ projectId: s.projectId, targetProjectId: targetId });
      const invalidationCommands = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => command.type);
      expect(invalidationCommands).toEqual(
        expect.arrayContaining(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]),
      );
      await expect(respawnAgent(db, s.coordinator.id)).rejects.toThrow(
        /scope|link|invalid|unavailable|development task/i,
      );

      await projectCaller.addLink({ projectId: s.projectId, targetProjectId: targetId });
      await projectCaller.update({
        id: targetId,
        repoUrl: "https://gitlab.com/target/recovered",
        gitToken: await sealTestSecret(
          db,
          s.accountId,
          "synthetic-recovered-token",
          gitTokenBinding("https://gitlab.com/target/recovered"),
        ),
      });
      await expect(respawnAgent(db, s.coordinator.id)).rejects.toThrow(/manual|invalid|start/i);
      vi.mocked(sendRuntimeCommand).mockClear();

      await respawnAgent(db, s.coordinator.id, { manual: true });

      expect(lastSpawnCommand()).toMatchObject({
        gitConfig: {
          repoUrl: "https://gitlab.com/target/recovered",
          worktree: { type: "Detached", parentBranch: "recover-target-main" },
        },
      });
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent).toMatchObject({ state: "errored", sessionId: null, branchName: "b1" });
      const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command);
      expect(commands.some((command) => command.type === "SpawnAgent")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fresh-resets an invalidated adviser onto the writable host after scope clear and drops queued input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskStatus: "running",
        coordinatorState: "idle",
      });
      const targetId = await targetFor(db, s, s.coordinatorRoleId, "cleared-scope");
      await db
        .update(members)
        .set({ role: "owner" })
        .where(eq(members.organizationId, s.accountId));
      const { runtimeId } = await runtimeFor(db, s.accountId);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db
        .update(agents)
        .set({
          runtimeId,
          sessionId: "old-advisory-session",
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          worktreePath: "/tmp/old-advisory-worktree",
          executionRepo: {
            kind: "git",
            projectId: targetId,
            repoUrl: "https://github.com/target/cleared-scope",
            defaultBranch: "cleared-scope-main",
            gitProvider: "github",
            readOnly: true,
          },
          executionProjectId: targetId,
        })
        .where(eq(agents.id, s.coordinator.id));

      await projectRouter
        .createCaller(ctxFor(db, s))
        .removeLink({ projectId: s.projectId, targetProjectId: targetId });
      const invalidationCommands = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => command.type);
      expect(invalidationCommands).toEqual(
        expect.arrayContaining(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]),
      );
      await roleRouter.createCaller(ctxFor(db, s)).update({
        projectId: s.projectId,
        id: s.coordinatorRoleId,
        scopeProjectId: null,
      });
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "stale advisory input",
        kind: "review_notice",
      });
      vi.mocked(sendRuntimeCommand).mockClear();

      await respawnAgent(db, s.coordinator.id, { manual: true });

      expect(lastSpawnCommand()).toMatchObject({
        gitConfig: {
          repoUrl: "https://github.com/o/r",
          worktree: { type: "Branch", parentBranch: "main" },
        },
      });
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent).toMatchObject({
        state: "errored",
        sessionId: null,
        errorType: null,
        executionProjectId: s.projectId,
      });
      expect(agent?.executionRepo).toMatchObject({ projectId: s.projectId, readOnly: false });
      expect(agent?.executionGeneration).toBe(2);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id)),
      ).toHaveLength(1);
      const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type);
      expect(commands).toContain("SpawnAgent");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
