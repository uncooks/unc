import { agentDataRemovals } from "@/server/db/schema";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import {
  HOST_RUNTIME_CAPABILITIES,
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
} from "@/server/runtime/protocol";
import { type SealedEnvelope } from "@/lib/sealed-secret";
import {
  agents,
  events,
  members,
  pendingAgentInputs,
  projectLinks,
  projectMembers,
  projectGitRemotes,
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
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { settleExactRuntimeSpawnEffectFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  attachFixtureRepository,
  DEFAULT_FIXTURE_REPOSITORY,
  scaffoldTask,
  updateTaskPolicy,
} from "../helpers/fixtures";
import {
  connectTestRuntime as connectRuntimeFixture,
  createTestRuntime,
} from "../helpers/runtime-fixtures";
import { projectGitEnvelope as envelopeForProject, seedProjectGitToken } from "../helpers/secrets";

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
        command,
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
        const startBranch = command.type === "ProviderOp" && command.op.type === "checkStartBranch";
        if (startBranch) {
          expect(command).toMatchObject({
            provider: "github",
            repoUrl: DEFAULT_FIXTURE_REPOSITORY.repoUrl,
            op: {
              branch: DEFAULT_FIXTURE_REPOSITORY.defaultBranch ?? "main",
              expectedRepositoryId: DEFAULT_FIXTURE_REPOSITORY.forgeRepoId,
            },
          });
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? "test",
          accepted: true,
          ...(startBranch
            ? {
                result: {
                  ok: true,
                  value: {
                    signing: { ok: true, value: { requiresSignedCommits: false } },
                    existence: { ok: true, value: { exists: true } },
                  },
                },
              }
            : {}),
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
import { removalPending } from "@/server/engine/agent-data-removal";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { projectRouter } from "@/server/trpc/routers/project";
import { roleRouter } from "@/server/trpc/routers/role";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { actionCredentials } from "../helpers/action-envelope";
import { TEST_SPAWN_INCARNATION_ID } from "../helpers/runtime-signal";

function connectTestRuntime(db: TestDb, runtimeId: string) {
  const session = registerStubRuntimeSocket(runtimeId, [
    ...HOST_RUNTIME_CAPABILITIES,
    ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
    PINNED_START_BRANCH_CHECK_CAPABILITY,
  ]);
  return connectRuntimeFixture(db, runtimeId, { session });
}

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

let nextFixtureRepoId = 700;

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
  });
  if (repo) {
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: id },
      {
        repoUrl: `https://github.com/target/${slug}`,
        defaultBranch: `${slug}-main`,
        forgeRepoId: String(nextFixtureRepoId++),
      },
    );
    await seedProjectGitToken(db, {
      accountId: s.accountId,
      projectId: id,
      plaintext: `${slug}-token`,
    });
  }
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
      await removeFixtureAgents(db, repo.taskId, repo.coordinator.id);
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
        repository: false,
        taskStatus: "created",
        coordinatorState: "unknown",
        taskNumber: 2,
        taskSlug: "unscoped-scratch",
      });
      await removeFixtureAgents(db, scratch.taskId, scratch.coordinator.id);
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
        repository: false,
        taskStatus: "created",
        coordinatorState: "unknown",
      });
      await removeFixtureAgents(db, s.taskId, s.coordinator.id);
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

  it("refuses a historical Git execution without a frozen snapshot, even after a role scope edit", async () => {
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

      expect(lastSpawnCommand()).toBeUndefined();
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(agent).toMatchObject({
        state: "errored",
        executionProjectId: null,
        executionRepo: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["finite", "conversational"] as const)(
    "%s closed legacy target does not respawn while its checkout removal is pending",
    async (lifecycle) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskStatus: "created",
          coordinatorState: "unknown",
          repository: lifecycle === "conversational" ? false : undefined,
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
        expect(await removalPending(db, runtimeId, spawned.id)).toMatchObject({
          scope: "checkout",
        });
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
          expect(result).toMatchObject({
            reopened: false,
            respawned: false,
            removalWait: { until: expect.any(Date) as Date },
          });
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

  it("refuses to dispatch a brand-new row after its resolved repository link is revoked", async () => {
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
      expect(agent).toMatchObject({ state: "errored", pid: null, worktreePath: "" });
      const [spawn] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "runtime_spawn"));
      expect(spawn).toMatchObject({ state: "dead", dispatchedAt: null });
      expect(lastSpawnCommand()).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to dispatch after repository identity changes during first-start preparation", async () => {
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
          .update(projectGitRemotes)
          .set({ forgeRepoId: "9999" })
          .where(eq(projectGitRemotes.projectId, targetId));
        return "scoped-prompt";
      });

      await expect(startFixture(db, s, runtimeId)).resolves.toMatchObject({
        spawned: true,
      });
      const [agent] = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(agent).toMatchObject({ state: "errored", errorType: null });
      const [spawn] = await db.select().from(taskEffects);
      expect(spawn).toMatchObject({
        effectKind: "runtime_spawn",
        state: "dead",
        dispatchedAt: null,
        lastError: "Task repository or base branch is unavailable",
      });
      expect(lastSpawnCommand()).toBeUndefined();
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
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Missing execution task");
      const { snapshot } = await resolveNewAgentExecutionTarget(
        db,
        s.projectId,
        s.coordinatorRoleId,
        task.deliveryCode,
        task,
      );
      await db
        .update(agents)
        .set({ executionRepo: snapshot, executionProjectId: targetId })
        .where(eq(agents.id, s.coordinator.id));
      const projectCaller = projectRouter.createCaller(ctxFor(db, s));
      await projectCaller.removeLink({ projectId: s.projectId, targetProjectId: targetId });
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "StopAgent" ||
              command.type === "RemoveWorktree" ||
              command.type === "PurgeAgentSession",
          ),
      ).toEqual([]);
      const [removal] = await db
        .select()
        .from(agentDataRemovals)
        .where(eq(agentDataRemovals.agentId, s.coordinator.id));
      if (!removal) throw new Error("Missing durable removal");
      expect(removal).toMatchObject({ runtimeId, scope: "agent" });
      await expect(respawnAgent(db, s.coordinator.id)).rejects.toThrow(
        /scope|link|invalid|unavailable|development task/i,
      );

      await projectCaller.addLink({ projectId: s.projectId, targetProjectId: targetId });
      const scope = { accountId: s.accountId, projectId: targetId };
      const prior = await defaultProjectRemote(db, scope);
      if (!prior) throw new Error("Missing original scoped attachment");
      await db.transaction((tx) => retireProjectRemote(tx, prior, "retiring"));
      await db.transaction((tx) => retireProjectRemote(tx, prior, "retired"));
      await attachFixtureRepository(db, scope, {
        repoUrl: "https://gitlab.com/target/recovered",
        forgeRepoId: "1700",
        defaultBranch: "recover-target-main",
      });
      await seedProjectGitToken(db, { ...scope, plaintext: "synthetic-recovered-token" });
      await expect(respawnAgent(db, s.coordinator.id)).rejects.toThrow(/manual|invalid|start/i);
      await expect(respawnAgent(db, s.coordinator.id, { manual: true })).rejects.toThrow(
        "Agent data removal is pending",
      );
      await settleAgentDataRemoval(db, removal, { done: true });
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
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) =>
              command.type === "StopAgent" ||
              command.type === "RemoveWorktree" ||
              command.type === "PurgeAgentSession",
          ),
      ).toEqual([]);
      const [removal] = await db
        .select()
        .from(agentDataRemovals)
        .where(eq(agentDataRemovals.agentId, s.coordinator.id));
      if (!removal) throw new Error("Missing durable removal");
      expect(removal).toMatchObject({ runtimeId, scope: "agent" });
      await roleRouter.createCaller(ctxFor(db, s)).update({
        projectId: s.projectId,
        id: s.coordinatorRoleId,
        scopeProjectId: null,
      });
      await expect(respawnAgent(db, s.coordinator.id, { manual: true })).rejects.toThrow(
        "Agent data removal is pending",
      );
      await settleAgentDataRemoval(db, removal, { done: true });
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
