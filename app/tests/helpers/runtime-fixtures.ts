import { sqlProfileFixture } from "./sql-profile/context";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  authorityForRuntime,
  markRuntimeReady,
  markRuntimeUnready,
  registerStubRuntimeSocket,
  type LocalReadySession,
} from "@/server/runtime/connection";
import { ulid } from "ulid";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  accounts,
  members,
  projects,
  roles,
  runtimes,
  runtimeAuthorityGates,
  runtimeStateStreamCursors,
  tasks,
  taskStates,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import type { AppDb } from "@/server/db/client";
import type { TestDb } from "./db";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { taskCreationPolicy } from "@/lib/task-policy";
import { installLegacyTaskStatusPreset, type NonCreatedTaskStatus } from "./task-state-preset";
import { TEST_EXECUTION_IDENTITY } from "./runtime-signal";
import { seedAgentLifecycleProjection } from "./lifecycle";
import { seedAccount, seedTestGitPat } from "./secrets";
import { fixtureExecution, attachFixtureRepository, DEFAULT_FIXTURE_REPOSITORY } from "./fixtures";

/** Seed authority gates for fixtures that insert runtime rows directly. */
export const seedRuntimeAuthorityGates = sqlProfileFixture(
  "seedRuntimeAuthorityGates",
  seedRuntimeAuthorityGatesImpl,
);

async function seedRuntimeAuthorityGatesImpl(db: AppDb): Promise<void> {
  await db.execute(sql`INSERT INTO ${runtimeAuthorityGates} (runtime_id)
    SELECT id FROM ${runtimes} ON CONFLICT DO NOTHING`);
}

/**
 * Install or update a fixture cursor independently of the runtime owner row.
 * A given `sequence` is installed as a snapshot high-water, so it is also the
 * supersession floor unless `snapshotSequence` says otherwise.
 */
export const setRuntimeStateStream = sqlProfileFixture(
  "setRuntimeStateStream",
  setRuntimeStateStreamImpl,
);

async function setRuntimeStateStreamImpl(
  db: AppDb,
  runtimeId: string,
  input: { epoch?: string | null; sequence?: number; snapshotSequence?: number },
): Promise<void> {
  const update = {
    ...input,
    ...(input.snapshotSequence === undefined && input.sequence !== undefined
      ? { snapshotSequence: input.sequence }
      : {}),
  };
  await db
    .insert(runtimeStateStreamCursors)
    .values({ runtimeId, ...update })
    .onConflictDoUpdate({
      target: runtimeStateStreamCursors.runtimeId,
      set: update,
    });
}

export const createTestRuntime = sqlProfileFixture("createTestRuntime", createTestRuntimeImpl);

async function createTestRuntimeImpl(
  db: AppDb,
  opts: {
    accountId: string;
    assigneeUserId?: string;
    name?: string;
    maxAgents?: number | null;
    availableAdapters?: (typeof runtimes.$inferInsert)["availableAdapters"];
    /** Explicit id — for tests that depend on the `orderBy(runtimes.id)` tiebreak. */
    id?: string;
  },
): Promise<{ runtimeId: string; apiKey: string }> {
  const [account] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, opts.accountId));
  if (!account)
    await seedAccount(db, { id: opts.accountId, slug: `runtime-account-${opts.accountId}` });
  if (opts.assigneeUserId !== undefined) {
    await db
      .insert(users)
      .values({
        id: opts.assigneeUserId,
        name: opts.assigneeUserId,
        email: `${opts.assigneeUserId}@runtime-fixtures.test`,
      })
      .onConflictDoNothing({ target: users.id });
  }
  const apiKey = `rt_${ulid()}`;
  const apiKeyHash = hashApiKey(apiKey);
  const id = opts.id ?? ulid();
  await db.insert(runtimes).values({
    id,
    accountId: opts.accountId,
    assigneeUserId: opts.assigneeUserId ?? null,
    name: opts.name ?? "test-runtime",
    maxAgents: opts.maxAgents ?? null,
    apiKeyHash,
    status: "disconnected",
    // Covers the scaffold roles (`claude/sonnet`) so scheduled starts are compatible.
    availableAdapters: opts.availableAdapters ?? [
      { id: "claude", name: "Claude", models: [{ id: "opus" }, { id: "sonnet" }] as const },
    ],
  });
  await seedRuntimeAuthorityGates(db);
  return { runtimeId: id, apiKey };
}

/** Exercise the production membership removal path, including Dedicated runtime retirement. */
export async function offboardRuntimeAssignee(
  db: AppDb,
  { accountId, membershipId }: { accountId: string; membershipId: string },
) {
  const { memberRouter } = await import("@/server/trpc/routers/member");
  const userId = ulid();
  const email = `${userId}@test.local`;
  const now = new Date();
  await db.insert(users).values({ id: userId, name: "Offboarding admin", email });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: now,
  });
  return memberRouter
    .createCaller({
      db,
      session: {
        session: {
          id: ulid(),
          userId,
          token: "test-offboarding",
          expiresAt: new Date(now.getTime() + 60_000),
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: accountId,
        },
        user: {
          id: userId,
          name: "Offboarding admin",
          email,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    })
    .remove({ accountId, memberId: membershipId });
}

/** Install fresh durable presence and publish the identical local session. */
export const connectTestRuntime = sqlProfileFixture("connectTestRuntime", connectTestRuntimeImpl);

async function connectTestRuntimeImpl(
  db: AppDb,
  runtimeId: string,
  options: { session?: LocalReadySession; now?: Date; localReady?: boolean } = {},
): Promise<LocalReadySession> {
  await seedRuntimeAuthorityGates(db);
  const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
  if (!runtime) throw new Error(`Test runtime ${runtimeId} is missing`);
  const selected: LocalReadySession =
    options.session ??
    (runtime.activeConnectionId !== null && runtime.activeConnectionSeq !== null
      ? {
          runtimeId,
          connectionId: runtime.activeConnectionId,
          activeConnectionSeq: runtime.activeConnectionSeq,
        }
      : (authorityForRuntime(runtimeId) ??
        (options.localReady === false
          ? { runtimeId, connectionId: `test:${runtimeId}`, activeConnectionSeq: 1 }
          : registerStubRuntimeSocket(runtimeId))));
  const session: LocalReadySession = {
    runtimeId: selected.runtimeId,
    connectionId: selected.connectionId,
    activeConnectionSeq: selected.activeConnectionSeq,
  };
  if (session.runtimeId !== runtimeId)
    throw new Error("Test runtime session belongs to another runtime");
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: session.connectionId,
      activeConnectionSeq: session.activeConnectionSeq,
      connectionLeaseAt: options.now ?? new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  if (options.localReady === false)
    markRuntimeUnready(runtimeId, session.connectionId, session.activeConnectionSeq);
  else markRuntimeReady(runtimeId, session.connectionId, session.activeConnectionSeq);
  return session;
}

// Monotonic counter disambiguating seedWorkflowWithTwoAgents() calls that land
// in the same ~4s window. ulid()'s first 8 chars only encode the top 40 of 48
// timestamp bits, so two calls issued close together can produce ulids that
// share an identical slice(0, 8) prefix, colliding on the account/project
// unique-slug and user-email unique constraints. `seq` guarantees uniqueness
// deterministically regardless of timing.
let seedSeq = 0;

/** Minimal org + project + workflow + task + coordinator/worker agents for runtime tests. */
export const seedWorkflowWithTwoAgents = sqlProfileFixture(
  "seedWorkflowWithTwoAgents",
  seedWorkflowWithTwoAgentsImpl,
);

async function seedWorkflowWithTwoAgentsImpl(
  db: TestDb,
  opts: {
    freezeGitExecution?: boolean;
    workerRuntimeId: string;
    coordinatorRuntimeId: string;
    executionIdentity?: {
      executionGeneration: number;
      spawnIncarnationId: string;
      turnEpoch: number;
    };
    workerState?: "idle" | "working";
    taskStatus?: "created" | NonCreatedTaskStatus;
  },
) {
  const seq = String(seedSeq++);

  const accountId = ulid();
  await seedAccount(db, {
    id: accountId,
    slug: `rt-org-${accountId.slice(0, 8)}-${seq}`,
    createdAt: new Date(),
  });

  const userId = ulid();
  await db.insert(users).values({
    id: userId,
    name: `rt-user-${userId.slice(0, 8)}-${seq}`,
    email: `u-${userId.slice(0, 8)}-${seq}@test.local`,
  });

  const membershipId = ulid();
  await db.insert(members).values({
    id: membershipId,
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });

  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8)}-${seq}`,
    accountId,
  });
  const remote = await attachFixtureRepository(
    db,
    { accountId, projectId },
    DEFAULT_FIXTURE_REPOSITORY,
  );
  await seedTestGitPat(db, {
    accountId,
    gitProvider: remote.gitProvider,
    origin: remote.origin,
    plaintext: "tok",
    projectIds: [projectId],
    repositories: [remote],
  });

  const coordRoleId = ulid();
  const workerRoleId = ulid();
  await db.insert(roles).values([
    {
      id: coordRoleId,
      projectId,
      name: "Coordinator",
      description: "Coordinator",
      systemPrompt: "coord",
      agent: { type: "claude", model: "sonnet" },
    },
    {
      id: workerRoleId,
      projectId,
      name: "Worker",
      description: "Worker",
      systemPrompt: "work",
      agent: { type: "claude", model: "sonnet" },
    },
  ]);

  const workflowId = ulid();
  await db.insert(workflows).values({
    id: workflowId,
    projectId,
    name: "Default",
    coordinatorRoleId: coordRoleId,
  });

  // Only the participant (worker) role belongs in workflow_roles — the
  // coordinator is tracked by workflows.coordinatorRoleId.
  await db.insert(workflowRoles).values([{ workflowId, roleId: workerRoleId }]);

  const taskId = ulid();
  const task = withTaskExecutionPolicy({
    id: taskId,
    projectId,
    number: 1,
    workflowId,
    slug: "task-1",
    title: "Task",
    content: "Task",
    createdBy: userId,
    ...taskCreationPolicy({ product: "code" }),
    remoteId: remote.id,
    baseBranch: remote.defaultBranch,
  }) satisfies typeof tasks.$inferInsert;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy(task),
    commandId: `test:runtime-fixture:${seq}:task`,
    ingress: "runtime_signal",

    receipt: { scope: "project", scopeId: task.projectId },
  });
  const taskStatus = opts.taskStatus ?? "running";
  const taskStateRevision =
    taskStatus === "created"
      ? 1
      : (await installLegacyTaskStatusPreset(db, taskId, taskStatus)).revision;
  const terminalTask =
    taskStatus === "completed" || taskStatus === "cancelled" || taskStatus === "failed";

  const testAgentConfig = { type: "claude" as const, model: "opus" };

  const execution = opts.freezeGitExecution ? await fixtureExecution(db, taskId) : {};
  const [coordAgent] = await db
    .insert(agents)
    .values({
      taskId,
      ...execution,
      runtimeId: opts.coordinatorRuntimeId,
      roleId: coordRoleId,
      state: terminalTask ? "unknown" : "idle",
      agentConfig: testAgentConfig,
      worktreePath: "/c",
      branchName: "main",
      wireName: "coordinator",
      instanceIndex: 1,
      executionGeneration:
        opts.executionIdentity?.executionGeneration ?? TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId:
        opts.executionIdentity?.spawnIncarnationId ?? TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: opts.executionIdentity?.turnEpoch ?? TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .returning({ id: agents.id });

  const [workerAgent] = await db
    .insert(agents)
    .values({
      taskId,
      ...execution,
      runtimeId: opts.workerRuntimeId,
      roleId: workerRoleId,
      state: terminalTask ? "unknown" : (opts.workerState ?? "working"),
      agentConfig: testAgentConfig,
      worktreePath: "/w",
      branchName: "main",
      wireName: "worker",
      instanceIndex: 1,
      executionGeneration:
        opts.executionIdentity?.executionGeneration ?? TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId:
        opts.executionIdentity?.spawnIncarnationId ?? TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: opts.executionIdentity?.turnEpoch ?? TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .returning({ id: agents.id });

  if (!coordAgent || !workerAgent) {
    throw new Error("agent insert failed");
  }
  await seedAgentLifecycleProjection(db, coordAgent.id);
  await seedAgentLifecycleProjection(db, workerAgent.id);

  await db
    .update(taskStates)
    .set({ lifecycleVersion: taskStateRevision + 1 })
    .where(eq(taskStates.taskId, taskId));

  return {
    accountId,
    userId,
    membershipId,
    projectId,
    taskId,
    coordinatorAgentId: coordAgent.id,
    workerAgentId: workerAgent.id,
    workflowId,
  };
}

/** Deliver the runtime's successful answer for an expected agent data removal. */
export async function confirmTestAgentDataRemoval(
  db: AppDb,
  runtimeId: string,
  agentId: number,
  scope: "checkout" | "agent" = "checkout",
) {
  const { removalPending } = await import("@/server/engine/agent-data-removal");
  const { settleAgentDataRemoval } = await import("@/server/engine/agent-data-removal-settlement");
  const row = await removalPending(db, runtimeId, agentId);
  if (row?.scope !== scope) throw new Error(`Missing ${scope} removal for agent ${agentId}`);
  await settleAgentDataRemoval(db, row, { done: true });
}
