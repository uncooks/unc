import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  resolveNewAgentExecutionTarget,
  resolveStoredAgentExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import { resolveCoordinatorStartConfig } from "@/server/engine/coordinator-start-config";
import {
  readScheduledDispatchConfigurations,
  spawnCoordinatorAndDeliverTask,
} from "@/server/engine/scheduled-dispatch";
import { must } from "../helpers/assert";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";

import { flushBackgroundWork } from "@/server/engine/background";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  projectGitEnvelope as envelopeForProject,
  sealTestSecret,
  seedAccount,
  seedProjectGitToken,
  seedRuntimeEnv,
} from "../helpers/secrets";
/**
 * Repo-less (collab superproject) end-to-end: a project with NO repository can
 * be created, seeded, have its manager spawned and a task dispatched on it —
 * and every spawn carries no git config at all, which is the runtime's only
 * signal to use a scratch workspace instead of a clone.
 *
 * Each behaviour is paired with a repo-backed regression assertion: this wave
 * makes four `projects` columns nullable, and the failure mode that matters is
 * a repo-BACKED project silently losing its git config.
 *
 * On `gitConfig == null`: `spawnAgentCommand` coerces `null → undefined`, so the
 * field is absent from the wire message rather than serialised as null (Rust
 * decodes a missing `gitConfig` as `None`). Assertions therefore use loose
 * equality against null, which accepts both.
 */
import {
  agents,
  documentKinds,
  members,
  memories,
  memoryKinds,
  projects,
  projectSerials,
  roles,
  runtimes,
  secrets,
  taskEffects,
  taskFollowupCycleOwners,
  taskLabels,
  tasks,
  taskStates,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { resolveTaskState } from "@/server/task-state/resolve";
import { and, asc, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { FIXTURE_GIT_ROUTE, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import { TEST_SPAWN_INCARNATION_ID } from "../helpers/runtime-signal";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

import { seedAgentLifecycleProjection } from "../helpers/lifecycle";

vi.mock("@/server/git/webhook-setup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/git/webhook-setup")>()),
  setupProjectWebhook: vi.fn(() => Promise.resolve("no_public_origin" as const)),
}));

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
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
        if (command.type === "ProviderOp" && command.op.type === "probe") {
          expect(command).toMatchObject({
            repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
            provider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
          });
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? "test",
          accepted: true,
          ...(command.type === "ProviderOp" && command.op.type === "probe"
            ? {
                result: {
                  ok: true,
                  value: {
                    gitProvider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
                    defaultBranch: "main",
                    repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
                  },
                },
              }
            : {}),
        };
      },
    ),
  };
});

vi.mock("@/server/engine/lifecycle", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  return {
    ...actual,
    executeSpawnWorker: vi.fn(actual.executeSpawnWorker),
    buildCoordinatorInitialPrompt: vi.fn(() => Promise.resolve("initial-prompt")),
  };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

vi.mock("@/server/engine/manager-provisioning", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/manager-provisioning")>(
    "@/server/engine/manager-provisioning",
  );
  return {
    ...actual,
    buildManagerContext: vi.fn(() => Promise.resolve("test-manager-context")),
  };
});

vi.mock("@/server/engine/delivery", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/delivery")>(
    "@/server/engine/delivery",
  );
  return {
    ...actual,
    deliverOrQueueToAgent: vi.fn(() => Promise.resolve()),
  };
});

import { executeSpawnWorker, respawnAgent } from "@/server/engine/lifecycle";
import { selectUnpinnedRuntime } from "@/server/engine/runtime-pinning";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { projectRouter } from "@/server/trpc/routers/project";

import { UNC_SEED_MEMORIES } from "@/server/engine/prompts/unc";
import { readTaskStatus } from "../helpers/task-lifecycle";

beforeAll(() => {
  process.env.VITEST = "true";
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
});

interface Seeded {
  accountId: string;
  userId: string;
  projectId: string;
  workflowId: string;
  coordRoleId: string;
  taskId: string;
}

function lastSpawnCommand() {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map((call) => call[1])
    .filter((command) => command.type === "SpawnAgent")
    .at(-1);
}

async function startCreatedFixture(db: TestDb, taskId: string, runtimeId: string) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) throw new Error("dispatch fixture task is missing");
  const result = await startFixtureTask(db, { taskId, runtimeId });
  await flushBackgroundWork();
  return result;
}

/** A `created` task on a project that either has a repo or does not. */
const testRepository = FIXTURE_GIT_ROUTE;

async function seedCreatedTask(db: TestDb, opts: { repo: boolean }): Promise<Seeded> {
  const accountId = ulid();
  await seedAccount(db, {
    id: accountId,
    slug: `a-${accountId.slice(0, 8)}`,
    createdAt: new Date(),
  });
  const userId = ulid();
  await db
    .insert(users)
    .values({ id: userId, name: "t", email: `u-${userId.slice(0, 8)}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8).toLowerCase()}`,
    accountId,
    ...(opts.repo
      ? {
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github" as const,
          forgeRepoId: testRepository.verifiedOwner.repositoryId,
        }
      : { repoUrl: null, defaultBranch: null, gitProvider: null }),
  });
  if (opts.repo) await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "t" });
  const coordRoleId = ulid();
  await db.insert(roles).values({
    id: coordRoleId,
    projectId,
    name: "Coordinator",
    description: "c",
    systemPrompt: "c",
    agent: { type: "claude", model: "opus" },
  });
  const workflowId = ulid();
  await db
    .insert(workflows)
    .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
  // Deliberately NO `workflow_roles` rows for the repo-less case: that is the
  // shape the seeder actually produces (coordinator-only, tracked by
  // `workflows.coordinatorRoleId`), so the dispatch/respawn cases below run
  // against the real thing rather than a shape no repo-less project ever has.
  if (opts.repo) await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });
  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    commandId: `test:repo-less:create:${taskId}`,
    ingress: "browser",
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId,
      number: 1,
      workflowId,
      slug: "t-1",
      title: "t",
      content: "t",
      deliveryCode: "required",
      resultRequirement: "required",
      createdBy: userId,
    }),

    receipt: { scope: "project", scopeId: projectId },
  });
  await db
    .insert(projectSerials)
    .values({ projectId, kind: "task", value: 1 })
    .onConflictDoUpdate({
      target: [projectSerials.projectId, projectSerials.kind],
      set: { value: sql`GREATEST(${projectSerials.value}, 1)` },
    });
  return { accountId, userId, projectId, workflowId, coordRoleId, taskId };
}

async function seedProjectCreator(db: TestDb) {
  const accountId = ulid();
  await seedAccount(db, { id: accountId, slug: `a-${accountId.slice(0, 8).toLowerCase()}` });
  const userId = ulid();
  await db.insert(users).values({ id: userId, name: "t", email: `u-${userId}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });
  return {
    accountId,
    caller: projectRouter.createCaller({
      db,
      session: { user: { id: userId }, session: {} },
    } as never),
  };
}

async function kindNames(db: TestDb, projectId: string) {
  const memory = await db.select().from(memoryKinds).where(eq(memoryKinds.projectId, projectId));
  const document = await db
    .select()
    .from(documentKinds)
    .where(eq(documentKinds.projectId, projectId));
  const labels = await db
    .select()
    .from(taskLabels)
    .where(eq(taskLabels.projectId, projectId))
    .orderBy(asc(taskLabels.position));
  return {
    memory: memory.map((row) => row.name).sort(),
    document: document.map((row) => row.name).sort(),
    labels: labels.map((row) => row.name),
  };
}

const SCRATCH_KINDS = {
  memory: ["unc"],
  document: ["canvas", "decision", "general", "meeting-notes"],
  labels: ["discussion", "decision"],
};

describe("project creation and repository configuration", () => {
  it.each([
    { label: "repo-less", repo: false },
    { label: "repo-backed", repo: true },
  ])("creates the same Manager-only foundation for a $label project", async ({ repo }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, caller } = await seedProjectCreator(db);
      const gitToken = await sealTestSecret(db, accountId, "t");
      const created = await caller.createForAccount({
        accountId,
        slug: repo ? "code" : "product",
        ...(repo
          ? {
              repoUrl: "https://github.com/o/r",
              defaultBranch: "main",
              gitProvider: "github" as const,
              gitToken,
            }
          : {}),
      });
      expect(created).toBeTruthy();
      const projectId = created?.id ?? "";

      const row = (await db.select().from(projects).where(eq(projects.id, projectId)))[0];
      expect({
        repoUrl: row?.repoUrl,
        defaultBranch: row?.defaultBranch,
        gitProvider: row?.gitProvider,
      }).toEqual(
        repo
          ? { repoUrl: "https://github.com/o/r", defaultBranch: "main", gitProvider: "github" }
          : { repoUrl: null, defaultBranch: null, gitProvider: null },
      );
      expect(row?.memoryEnabled).toBe(true);
      expect(await envelopeForProject(db, projectId)).toEqual(repo ? gitToken.envelope : null);
      expect(JSON.stringify({ row, created })).not.toContain(gitToken.envelope.ct);
      expect(created?.gitToken).toEqual(repo ? { last4: null } : null);

      const roleRows = await db.select().from(roles).where(eq(roles.projectId, projectId));
      expect(roleRows.map((r) => r.name)).toEqual(["Manager"]);
      expect(row?.managerRoleId).toBe(roleRows[0]?.id);
      expect(
        await db.select().from(workflows).where(eq(workflows.projectId, projectId)),
      ).toMatchObject([
        { name: "Manager", isManagerWorkflow: true, coordinatorRoleId: roleRows[0]?.id },
      ]);

      expect(await kindNames(db, projectId)).toEqual(
        repo
          ? {
              memory: ["arch", "convention", "entity", "flow", "unc"],
              document: ["canvas", "general", "spec", "use-case"],
              labels: ["feature", "bug", "chore"],
            }
          : SCRATCH_KINDS,
      );
      const memoryRows = await db.select().from(memories).where(eq(memories.projectId, projectId));
      expect(memoryRows).toHaveLength(UNC_SEED_MEMORIES.length);
      expect(memoryRows.map((memory) => memory.description).sort()).toEqual(
        UNC_SEED_MEMORIES.map((memory) => memory.description).sort(),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a partial repo set instead of half-configuring the project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, caller } = await seedProjectCreator(db);
      await expect(
        caller.createForAccount({ accountId, slug: "half", repoUrl: "https://github.com/o/r" }),
      ).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("attaches a repository without changing memory, kinds or workflows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, caller } = await seedProjectCreator(db);
      const { id } = must(
        await caller.createForAccount({
          accountId,
          slug: "scratch",
          memoryEnabled: false,
          playbookIds: ["collab"],
        }),
        "project",
      );
      const findProject = async () =>
        (await db.select().from(projects).where(eq(projects.id, id)))[0];
      const readWorkflows = () =>
        db.select().from(workflows).where(eq(workflows.projectId, id)).orderBy(asc(workflows.id));
      const before = await readWorkflows();
      expect(before.map((row) => row.name).sort()).toEqual(["Manager", "collab"]);
      expect(await findProject()).toMatchObject({ memoryEnabled: false, repoUrl: null });
      expect(await kindNames(db, id)).toEqual(SCRATCH_KINDS);
      const repoUrl = "https://github.com/o/attached";
      await expect(caller.update({ id, repoUrl })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message:
          "This project has no repository configured — set repoUrl and defaultBranch together to attach one.",
      });
      expect(await findProject()).toMatchObject({ repoUrl: null, defaultBranch: null });

      const gitToken = await sealTestSecret(db, accountId, "attach-token");
      await caller.update({ id, repoUrl, defaultBranch: "main", gitToken });
      expect(await findProject()).toMatchObject({
        memoryEnabled: false,
        repoUrl,
        defaultBranch: "main",
        gitProvider: "github",
      });
      expect(await envelopeForProject(db, id)).toEqual(gitToken.envelope);
      expect(await kindNames(db, id)).toEqual(SCRATCH_KINDS);
      expect(await readWorkflows()).toEqual(before);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("dispatching a task on a repo-less project", () => {
  it.each([false, true])(
    "spawns a scratch task with configured runtime env=%s",
    async (withEnv) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, taskId } = await seedCreatedTask(db, { repo: false });
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: "00000000-0000-4000-8000-000000000002",
            activeConnectionSeq: 1,
          })
          .where(eq(runtimes.id, runtimeId));
        await connectTestRuntime(db, runtimeId);

        const sentinel = 'synthetic-runtime-secret\n"quoted"';
        const seededEnv = withEnv
          ? await seedRuntimeEnv(db, {
              accountId,
              runtimeId,
              env: { CUSTOMER_TOKEN: sentinel, EMPTY_TOKEN: "" },
            })
          : {};
        if (withEnv) {
          const other = await createTestRuntime(db, { accountId });
          await seedRuntimeEnv(db, {
            accountId,
            runtimeId: other.runtimeId,
            env: { OTHER_TOKEN: "synthetic-other-runtime-token" },
          });
        }

        // Canonical start pins the selected runtime independently of queue settings.
        const result = await startCreatedFixture(db, taskId, runtimeId);
        expect(result.spawned).toBe(true);

        const call = lastSpawnCommand();
        // Absent-or-null: `spawnAgentCommand` drops a null gitConfig from the wire.
        expect(call?.gitConfig == null).toBe(true);
        expect(call?.config.sealedEnv).toEqual(
          Object.fromEntries(
            Object.entries(seededEnv).map(([name, input]) => [name, input.envelope]),
          ),
        );
        expect(Object.keys(call?.config.env ?? {})).toEqual(["UNC_MCP_SESSION_TOKEN"]);
        expect(call?.config.env.UNC_MCP_SESSION_TOKEN).toEqual(expect.any(String));
        expect(JSON.stringify(call)).not.toContain(JSON.stringify(sentinel).slice(1, -1));
        const persisted = await db.select().from(secrets).where(eq(secrets.scopeId, runtimeId));
        expect(persisted).toHaveLength(withEnv ? 2 : 0);
        for (const row of persisted) {
          const input = seededEnv[row.name];
          expect(row.ciphertext).toBe(`${input?.envelope.enc}.${input?.envelope.ct}`);
        }

        // First-start admission persists the runtime pin for repo-less work.
        const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
        expect(taskRow?.runtimeId).toBe(runtimeId);
        expect(await readTaskStatus(db, taskRow?.id)).toBe("planning");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("still sends git config and pins the task for a repo-backed project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, projectId } = await seedCreatedTask(db, { repo: true });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      await startCreatedFixture(db, taskId, runtimeId);

      const call = lastSpawnCommand();
      expect(call?.gitConfig).toMatchObject({
        authScheme: (await envelopeForProject(db, projectId)) == null ? null : "github_token",
        ...testRepository,
        gitToken: await envelopeForProject(db, projectId),
        worktree: { type: "Branch", parentBranch: "main" },
      });

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      expect(taskRow?.runtimeId).toBe(runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("respawns a repo-less coordinator with no git config", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await startCreatedFixture(db, taskId, runtimeId);
      vi.mocked(executeSpawnWorker).mockClear();

      const agentRow = (await db.select().from(agents).where(eq(agents.taskId, taskId)))[0];
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, agentRow?.id ?? 0));

      await respawnAgent(db, agentRow?.id ?? 0);

      const call = lastSpawnCommand();
      expect(call?.gitConfig == null).toBe(true);
      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      expect(taskRow?.runtimeId).toBe(runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("selectUnpinnedRuntime candidate order", () => {
  /**
   * Account-owned runtimes take precedence over agent affinity. Durable pins
   * preserve the selected host after the first successful activation.
   */
  it("prefers the account runtime order over agent affinity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId: rtA } = await createTestRuntime(db, {
        accountId,
        id: "aaa-first",
      });
      const { runtimeId: rtB } = await createTestRuntime(db, {
        accountId,
        id: "zzz-last",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtA));
      await connectTestRuntime(db, rtA);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtB));
      await connectTestRuntime(db, rtB);

      // The agent lives on the runtime that sorts last.
      const [agentRow] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: rtB,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();

      const picked = await selectUnpinnedRuntime(db, { accountId, agentId: agentRow?.id, taskId });
      expect(picked?.id).toBe(rtA);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses account ordering before sibling affinity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId: rtA } = await createTestRuntime(db, {
        accountId,
        id: "aaa-first",
      });
      const { runtimeId: rtB } = await createTestRuntime(db, {
        accountId,
        id: "zzz-last",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtA));
      await connectTestRuntime(db, rtA);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtB));
      await connectTestRuntime(db, rtB);

      await db.insert(agents).values({
        taskId,
        runtimeId: rtB,
        roleId: coordRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
        instanceIndex: 1,
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });

      expect((await selectUnpinnedRuntime(db, { accountId, taskId }))?.id).toBe(rtA);
      expect((await selectUnpinnedRuntime(db, { accountId }))?.id).toBe(rtA);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never returns a runtime outside the account, however the agent got pinned to it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId: mine } = await createTestRuntime(db, {
        accountId,
        id: "zzz-mine",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, mine));
      await connectTestRuntime(db, mine);

      // A runtime owned by somebody outside this account. `agents.runtimeId` can
      // legitimately still point at one — removing a member does not clear the
      // column — so affinity must intersect with the account-reachable set
      // rather than trust the stored id, or a stale row would resurrect a host
      // the org no longer controls (with a freshly minted MCP JWT).
      const otherAccountId = ulid();
      // NOT `a-<ulid prefix>`: ulid()'s first 8 chars only encode the top
      // timestamp bits, so two ids minted in the same ~4s window collide on
      // `accounts_slug_unique` (see the note in runtime-fixtures.ts).
      await seedAccount(db, {
        id: otherAccountId,
        slug: `other-${otherAccountId}`,
        createdAt: new Date(),
      });
      const { runtimeId: foreign } = await createTestRuntime(db, {
        accountId: otherAccountId,
        id: "aaa-foreign",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, foreign));
      await connectTestRuntime(db, foreign);

      const [agentRow] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: foreign,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();

      const picked = await selectUnpinnedRuntime(db, { accountId, agentId: agentRow?.id, taskId });
      expect(picked?.id).toBe(mine);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("relocates when the preferred host is disconnected rather than failing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId: rtA } = await createTestRuntime(db, {
        accountId,
        id: "aaa-first",
      });
      const { runtimeId: rtB } = await createTestRuntime(db, {
        accountId,
        id: "zzz-last",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtA));
      await connectTestRuntime(db, rtA);
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, rtB));
      vi.mocked(isRuntimeConnected).mockImplementation((id: string) => id === rtA);

      const [agentRow] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: rtB,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();

      // Graceful relocation — the counterpart failure to "stranded on a
      // disconnected pin". The scratch workspace is lost, but the thread wakes.
      const picked = await selectUnpinnedRuntime(db, { accountId, agentId: agentRow?.id, taskId });
      expect(picked?.id).toBe(rtA);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("repo-requiring surfaces on a repo-less project", () => {
  it("listRepoFiles returns an empty listing instead of throwing (composer mount path)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId } = await seedCreatedTask(db, { repo: false });
      const caller = projectRouter.createCaller({
        db,
        session: { user: { id: userId }, session: {} },
      } as never);
      // Every @-mention surface fetches this on mount; an error here would be
      // an error in every composer in the project.
      await expect(caller.listRepoFiles({ projectId })).resolves.toEqual({ files: [] });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("checkBranchExists fails with PRECONDITION_FAILED, not a 500", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId } = await seedCreatedTask(db, { repo: false });
      const caller = projectRouter.createCaller({
        db,
        session: { user: { id: userId }, session: {} },
      } as never);
      await expect(caller.checkBranchExists({ projectId, branch: "main" })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("setupWebhook fails with PRECONDITION_FAILED", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId } = await seedCreatedTask(db, { repo: false });
      const caller = projectRouter.createCaller({
        db,
        session: { user: { id: userId }, session: {} },
      } as never);
      await expect(caller.setupWebhook({ id: projectId })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("project.update refuses a partial repo set and accepts a complete one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId, projectId, accountId } = await seedCreatedTask(db, { repo: false });
      const caller = projectRouter.createCaller({
        db,
        session: { user: { id: userId }, session: {} },
      } as never);

      await expect(caller.update({ id: projectId, defaultBranch: "main" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });

      // Attaching a repository later is the supported path — all fields at once.
      await caller.update({
        id: projectId,
        repoUrl: "https://github.com/o/r",
        gitToken: await sealTestSecret(db, accountId, "t"),
        defaultBranch: "main",
      });
      const row = (await db.select().from(projects).where(eq(projects.id, projectId)))[0];
      expect(row?.repoUrl).toBe("https://github.com/o/r");
      expect(row?.gitProvider).toBe("github");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("worktree teardown on a repo-less project", () => {
  it("stops every live agent and removes its workspace without a repoUrl", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      // One live agent (gets StopAgent) and one already-down agent holding a
      // scratch workspace (gets RemoveWorktree).
      await db.insert(agents).values([
        {
          taskId,
          runtimeId,
          roleId: coordRoleId,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/repos/agents/1/scratch",
          branchName: "",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        },
        {
          taskId,
          runtimeId,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/repos/agents/2/scratch",
          branchName: "",
          wireName: "dev-1",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        },
      ]);

      const { cleanupTaskWorktrees } = await import("@/server/engine/worktree-cleanup");
      await cleanupTaskWorktrees(db, taskId, null);

      const sent = vi.mocked(sendRuntimeCommand).mock.calls.map((c) => c[1]);
      const stops = sent.filter((c) => c.type === "StopAgent");
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({ keepWorktree: false });

      const removes = sent.filter((c) => c.type === "RemoveWorktree");
      expect(removes).toHaveLength(1);
      // No repoUrl field at all — `protocol.ts` types it `min(1).optional()`, so
      // an explicit null/"" would fail validation before it left the process.
      expect(removes[0]).toEqual({
        type: "RemoveWorktree",
        worktreePath: "/repos/agents/2/scratch",
        expectedAgentId: "2",
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });

      const rows = await db.select().from(agents).where(eq(agents.taskId, taskId));
      expect(rows.every((r) => r.state === "unknown" && r.worktreePath === "")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("removes the original repository checkout using its frozen owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, projectId, coordRoleId } = await seedCreatedTask(db, {
        repo: true,
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      const [agent] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          branchName: "b",
          worktreePath: "",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          executionProjectId: projectId,
          executionRepo: {
            kind: "git",
            projectId,
            repoUrl: testRepository.repoUrl,
            effectiveRepoUrl: testRepository.repoUrl,
            verifiedOwner: testRepository.verifiedOwner,
            gitProvider: "github",
            defaultBranch: "main",
            readOnly: false,
          },
        })
        .returning();
      if (!agent) throw new Error("Missing Git cleanup fixture");
      const worktreePath = `/repos/worktrees/github.com-o-r/${String(agent.id)}`;
      await db.update(agents).set({ worktreePath }).where(eq(agents.id, agent.id));
      // The project's current default does not own this checkout.
      await db
        .update(projects)
        .set({
          repoUrl: "https://github.com/other/default",
          forgeRepoId: "456",
        })
        .where(eq(projects.id, projectId));

      const { cleanupTaskWorktrees } = await import("@/server/engine/worktree-cleanup");
      await cleanupTaskWorktrees(db, taskId, "https://github.com/o/r");

      const removes = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((c) => c[1])
        .filter((c) => c.type === "RemoveWorktree");
      expect(removes).toEqual([
        {
          type: "RemoveWorktree",
          ...testRepository,
          worktreePath,
          expectedAgentId: String(agent.id),
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("purges the session with no repoUrl, selecting the scratch transcript layout", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db.insert(agents).values({
        taskId,
        runtimeId,
        roleId: coordRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
        instanceIndex: 1,
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });

      const { cleanupTaskWorktrees } = await import("@/server/engine/worktree-cleanup");
      await cleanupTaskWorktrees(db, taskId, null, { purgeSessions: true });

      const purges = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((c) => c[1])
        .filter((c) => c.type === "PurgeAgentSession");
      expect(purges).toHaveLength(1);
      // Absent `repoUrl` is MEANINGFUL here: it tells the runtime to hash the
      // scratch-workspace cwd rather than a worktree path that never existed.
      expect(purges[0]).not.toHaveProperty("repoUrl");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("cancel on a repo-less project", () => {
  it("cancelCreatedTask no longer reports 'project not found'", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, taskId } = await seedCreatedTask(db, { repo: false });
      const task = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      if (!task) throw new Error("seeded task missing");

      const { cancelCreatedTask } = await import("@/server/engine/task-cancel");
      await cancelCreatedTask(db, { task, projectId, agentId: null });

      const row = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      expect(await readTaskStatus(db, row?.id)).toBe("cancelled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("goal + delete paths on a repo-less project", () => {
  it("cascadeGoalTerminalForTask cancels the goal's children instead of silently returning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, userId, taskId, workflowId } = await seedCreatedTask(db, { repo: false });
      await updateTaskPolicy(db, taskId, { kind: "goal" });
      const childId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `test:repo-less:goal-child:${childId}`,
        ingress: "browser",
        task: withTaskExecutionPolicy({
          id: childId,
          projectId,
          number: 2,
          workflowId,
          slug: "t-2",
          title: "c",
          content: "c",
          deliveryCode: "required",
          resultRequirement: "required",
          createdBy: userId,
          goalTaskId: taskId,
          parentTaskId: taskId,
        }),

        receipt: { scope: "project", scopeId: projectId },
      });

      const { cascadeGoalTerminalForTask } = await import("@/server/engine/goal-terminal-cascade");
      await cascadeGoalTerminalForTask(db, { id: taskId, projectId }, "cancelled");

      // The old `if (!repoUrl) return` meant a crashed repo-less goalie left its
      // children dispatchable against a dead goal.
      const child = (await db.select().from(tasks).where(eq(tasks.id, childId)))[0];
      expect(await readTaskStatus(db, child?.id)).toBe("cancelled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("deleting a repo-less project reclaims its tasks' agents", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, userId, projectId, taskId, coordRoleId } = await seedCreatedTask(db, {
        repo: false,
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);
      await db.insert(agents).values({
        taskId,
        runtimeId,
        roleId: coordRoleId,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/repos/agents/3/scratch",
        branchName: "",
        wireName: "coordinator",
        instanceIndex: 1,
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });

      const caller = projectRouter.createCaller({
        db,
        session: { user: { id: userId }, session: {} },
      } as never);
      await caller.deleteForAccount({ accountId, id: projectId });

      const stops = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((c) => c[1])
        .filter((c) => c.type === "StopAgent");
      expect(stops).toHaveLength(1);
      expect(await db.select().from(projects).where(eq(projects.id, projectId))).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("the two waves' invariants together — repo-less AND conversational", () => {
  /**
   * The combination neither wave covers alone. W3 makes a repo-less spawn carry
   * no git config; W4a lands a `lifecycle='conversational'` task in `running`
   * rather than `planning` (a conversation has nothing to plan, and the
   * quiescence path only ever flips `running`). A collab task is BOTH at once,
   * and the two changes live on adjacent lines of the same function — exactly
   * where a merge silently drops one.
   */
  it("dispatches with no git config and lands in running with a runtime pin", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId } = await seedCreatedTask(db, { repo: false });
      await updateTaskPolicy(db, taskId, {
        kind: "collab",
        origin: "channel",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      await startCreatedFixture(db, taskId, runtimeId);

      const call = lastSpawnCommand();
      expect(call?.gitConfig == null).toBe(true);

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
      expect(taskRow?.runtimeId).toBe(runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["required", "not_required"] as const)(
    "a repository conversation with deliveryCode=%s gets its selected workspace and pin",
    async (deliveryCode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, taskId } = await seedCreatedTask(db, { repo: true });
        await updateTaskPolicy(db, taskId, {
          kind: "collab",
          origin: "channel",
          deliveryCode,
          resultRequirement: "optional",
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId,
        });
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: "00000000-0000-4000-8000-000000000002",
            activeConnectionSeq: 1,
          })
          .where(eq(runtimes.id, runtimeId));
        await connectTestRuntime(db, runtimeId);

        await startCreatedFixture(db, taskId, runtimeId);

        const call = lastSpawnCommand();
        if (deliveryCode === "required") expect(call?.gitConfig).toMatchObject(testRepository);
        else expect(call?.gitConfig == null).toBe(true);
        const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
        expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
        expect(taskRow?.runtimeId).toBe(runtimeId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("a repo-less FINITE task still lands in planning — the status is keyed on lifecycle, not on having a repo", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId } = await seedCreatedTask(db, { repo: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, runtimeId));
      await connectTestRuntime(db, runtimeId);

      await startCreatedFixture(db, taskId, runtimeId);

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("planning");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("successful conversational follow-up persists its cycle owner", () => {
  async function seedDormantConversation(db: TestDb, opts: { repo: boolean }) {
    const seeded = await seedCreatedTask(db, opts);
    await installLegacyTaskStatusPreset(db, seeded.taskId, "completed");
    await updateTaskPolicy(db, seeded.taskId, {
      kind: "collab",
      origin: "channel",
      deliveryCode: "not_required",
      resultRequirement: "optional",
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: seeded.accountId,
    });
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: "00000000-0000-4000-8000-000000000002",
        activeConnectionSeq: 1,
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId);
    const [agentRow] = await db
      .insert(agents)
      .values({
        taskId: seeded.taskId,
        runtimeId,
        roleId: seeded.coordRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
        instanceIndex: 1,
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      })
      .returning();
    // Narrow here rather than at each use site: the insert cannot return nothing,
    // and asserting it once keeps `agentRow` non-optional for every caller.
    if (!agentRow) throw new Error("agent insert returned no row");
    await seedAgentLifecycleProjection(db, agentRow.id);
    const [ownedAgent] = await db.select().from(agents).where(eq(agents.id, agentRow.id)).limit(1);
    if (
      !ownedAgent?.lastLifecycleEventId ||
      !ownedAgent.runtimeId ||
      !ownedAgent.turnIncarnationId
    ) {
      throw new Error("agent lifecycle owner missing");
    }
    const ownedRuntimeId = ownedAgent.runtimeId;
    const ownedIncarnationId = ownedAgent.turnIncarnationId;
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: seeded.taskId,
        agentId: ownedAgent.id,
        dedupeKey: `test:repo-less:exit:${seeded.taskId}`,
        previousLifecycleEventId: ownedAgent.lastLifecycleEventId,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: ownedAgent.id,
          runtimeId: ownedRuntimeId,
          executionGeneration: ownedAgent.executionGeneration,
          spawnIncarnationId: ownedIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    const state = await resolveTaskState(db, seeded.taskId);
    if (state?.phase !== "closed" || state.outcome !== "success") {
      throw new Error("successful conversation closure missing");
    }
    const [terminal] = await db
      .select({ eventId: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, seeded.taskId))
      .limit(1);
    await db.insert(taskEffects).values({
      id: ulid(),
      originKey: `lifecycle:${terminal?.eventId ?? "missing"}`,
      taskId: seeded.taskId,
      effectKind: "runtime_stop",
      target: String(agentRow.id),
      state: "succeeded",
      runtimeId: agentRow.runtimeId,
      agentId: String(agentRow.id),
      executionGeneration: agentRow.executionGeneration,
      spawnIncarnationId: agentRow.turnIncarnationId,
      originCycle: state.cycle,
      payload: { reason: "successful conversation closure" },
    });
    return { ...seeded, runtimeId, agentRow };
  }

  it("pins a repo-less conversation when it wakes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedDormantConversation(db, { repo: false });
      const { reopenConversationalTaskForAgent } = await import("@/server/engine/review");
      const res = await reopenConversationalTaskForAgent(db, s.taskId, s.agentRow, {
        userId: s.userId,
        source: "user",
      });
      expect(res.reopened).toBe(true);

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0];
      expect(await readTaskStatus(db, taskRow?.id)).toBe("running");
      const [owner] = await db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, s.taskId));
      expect(owner).toMatchObject({
        cycle: 2,
        agentId: s.agentRow.id,
        executionGeneration: 1,
        branchName: "",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still pins a repo-BACKED conversation, which needs its bare clone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedDormantConversation(db, { repo: true });
      const { reopenConversationalTaskForAgent } = await import("@/server/engine/review");
      const result = await reopenConversationalTaskForAgent(db, s.taskId, s.agentRow, {
        userId: s.userId,
        source: "user",
      });

      expect(result).toEqual({ reopened: true, respawned: true });
      const [owner] = await db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, s.taskId));
      expect(owner).toMatchObject({
        cycle: 2,
        agentId: s.agentRow.id,
        executionGeneration: 1,
        branchName: "",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("selectUnpinnedRuntime on a repo-backed task", () => {
  /**
   * `selectUnpinnedRuntime` replaced `selectAccountScopedConnectedRuntime` on
   * EVERY unpinned path, not just repo-less ones. So a repo-backed task reaching
   * the fallback with agents already on a host now prefers that host over the
   * lowest `runtimes.id`.
   *
   * That is INTENDED, not incidental: for a repo-backed task the preferred host
   * is where its worktree and bare clone already are, so re-cutting there is
   * strictly cheaper than relocating. A true first spawn is unaffected (no agent
   * has a runtime yet, so it degrades to the account-ordered pick).
   *
   * W4c CORRECTION — this comment used to name "its pin cleared by `ON DELETE
   * SET NULL` when a runtime row was deleted" as the way a repo-backed task
   * reaches this. It cannot be: `agents.runtimeId` carries the SAME `ON DELETE
   * SET NULL` as `tasks.runtimeId` (schema.ts), so deleting the runtime row
   * clears the affinity source in the same statement and the pick degrades to
   * the account-ordered one — pinned by the sibling test below. The genuinely
   * reachable repo-backed case is the MANAGER task, which `respawnAgent` never
   * pins (`!isManager`) and which resolves through `selectUnpinnedRuntime` with
   * its own `agentId` on every respawn; there the preference is exactly right,
   * since the manager's detached worktree and cwd-keyed transcript live on that
   * host. The assertions below still hold — they hand-insert `runtimeId` — so
   * only the justification was wrong.
   */
  it("prefers the agents' existing host after a pin is cleared, and still falls back on a first spawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: true });
      const { runtimeId: rtA } = await createTestRuntime(db, {
        accountId,
        id: "aaa-first",
      });
      const { runtimeId: rtB } = await createTestRuntime(db, {
        accountId,
        id: "zzz-last",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtA));
      await connectTestRuntime(db, rtA);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtB));
      await connectTestRuntime(db, rtB);

      // No agents yet → unchanged behaviour: the account-ordered first pick.
      expect((await selectUnpinnedRuntime(db, { accountId, taskId }))?.id).toBe(rtA);

      // Account-owned runtime ordering precedes agent affinity.
      const [agentRow] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: rtB,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "b",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      expect(
        (await selectUnpinnedRuntime(db, { accountId, agentId: agentRow?.id, taskId }))?.id,
      ).toBe(rtA);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The scenario the comment above USED to claim, run for real: deleting the
   * runtime row nulls `tasks.runtimeId` AND `agents.runtimeId` together, so
   * affinity has nothing to prefer and the pick is the account-ordered one —
   * i.e. that path's behaviour is unchanged by the affinity work. Pinned so the
   * claim cannot silently drift back.
   */
  it("a deleted runtime clears the agents' host too, so the pick degrades to the account order", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: true });
      const { runtimeId: rtA } = await createTestRuntime(db, {
        accountId,
        id: "aaa-first",
      });
      const { runtimeId: rtB } = await createTestRuntime(db, {
        accountId,
        id: "zzz-last",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtA));
      await connectTestRuntime(db, rtA);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtB));
      await connectTestRuntime(db, rtB);

      const [agentRow] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: rtB,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "b",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      await db.update(tasks).set({ runtimeId: rtB }).where(eq(tasks.id, taskId));

      // The pin-clearing event itself.
      await db.delete(runtimes).where(eq(runtimes.id, rtB));

      const refreshed = (
        await db
          .select()
          .from(agents)
          .where(eq(agents.id, agentRow?.id ?? 0))
          .limit(1)
      )[0];
      expect(refreshed?.runtimeId).toBeNull();
      expect(
        (await selectUnpinnedRuntime(db, { accountId, agentId: agentRow?.id, taskId }))?.id,
      ).toBe(rtA);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses account ordering for an unpinned manager-shaped task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, taskId, coordRoleId } = await seedCreatedTask(db, { repo: true });
      const { runtimeId: rtA } = await createTestRuntime(db, {
        accountId,
        id: "aaa-first",
      });
      const { runtimeId: rtB } = await createTestRuntime(db, {
        accountId,
        id: "zzz-last",
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtA));
      await connectTestRuntime(db, rtA);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "00000000-0000-4000-8000-000000000002",
          activeConnectionSeq: 1,
        })
        .where(eq(runtimes.id, rtB));
      await connectTestRuntime(db, rtB);

      // This direct picker call has no preferred user and therefore uses the
      // deterministic account-owned order.
      const [manager] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: rtB,
          roleId: coordRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/repos/worktrees/o-r/1",
          branchName: "",
          wireName: "manager",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0]?.runtimeId,
      ).toBeNull();

      expect(
        (await selectUnpinnedRuntime(db, { accountId, agentId: manager?.id, taskId }))?.id,
      ).toBe(rtA);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("delivery-aware execution target", () => {
  it("gives Other scratch on a repository host and preserves its stored target", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldVerifiedGitTask(db);
      await updateTaskPolicy(db, s.taskId, { deliveryCode: "not_required" });
      const target = await resolveNewAgentExecutionTarget(
        db,
        s.projectId,
        s.coordinatorRoleId,
        "not_required",
      );
      expect(target.snapshot.kind).toBe("scratch");
      await db
        .update(agents)
        .set({ executionRepo: target.snapshot, executionProjectId: s.projectId })
        .where(eq(agents.id, s.coordinator.id));
      const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(
        (await resolveStoredAgentExecutionTarget(db, must(agent, "fixture missing"))).snapshot.kind,
      ).toBe("scratch");
      expect(
        (await resolveNewAgentExecutionTarget(db, s.projectId, s.coordinatorRoleId, "required"))
          .snapshot.kind,
      ).toBe("git");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function startFixtureTask(
  db: Parameters<typeof spawnCoordinatorAndDeliverTask>[0],
  input: { taskId: string; runtimeId: string },
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  const config = (await readScheduledDispatchConfigurations(db, [input.taskId])).get(input.taskId);
  const [existingAgent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")));
  if (!task || !config) throw new Error("First-start fixture configuration missing");
  return spawnCoordinatorAndDeliverTask(db, {
    task,
    project: config.project,
    coordinatorRoleId: config.coordinatorRole.id,
    rt: { id: input.runtimeId },
    spawnConfig: await resolveCoordinatorStartConfig(
      db,
      task,
      config.workflow,
      config.coordinatorRole,
    ),
    autoResumeOnQuota: false,
    action: { commandId: `test-start:${input.taskId}` },
    ingress: "browser",
    ...(existingAgent ? { existingAgent } : {}),
  });
}
