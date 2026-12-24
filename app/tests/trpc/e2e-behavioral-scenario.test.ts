import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import { claimPendingInputDispatchRow } from "@/server/engine/delivery";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { gitTransportTokenBinding } from "@/lib/sealed-secret";
import { getAuth } from "@/server/auth/auth";
import {
  agentDataRemovals,
  agents,
  events,
  projectWebhookRegistrations,
  projects,
  runtimes,
  schedulerServiceWakeups,
  schedulerWakeups,
  taskEffects,
  tasks,
  workflows,
} from "@/server/db/schema";
import { mintTaskEventId } from "@/server/engine/events";
import {
  heldResultPublishTasksForE2e,
  setResultPublishHoldForE2e,
} from "@/server/engine/results/publication-e2e-hold";
import { runConversationRetention } from "@/server/engine/retention/conversation-retention";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import * as runtimeCommands from "@/server/runtime/commands";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import * as runtimeConnection from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import { readSchedulerRetryResumeCandidates, runRuntimeRetryPass } from "@/server/scheduler/tick";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { failEffect } from "@/server/task-state/effects/lease";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { createTRPCContext } from "@/server/trpc/context";
import {
  dispatchTaskEffectsAndWait,
  settleTaskAgentDataRemovalsAndWait,
} from "@/server/trpc/e2e-task-effects";
import type { AppRouter } from "@/server/trpc/router";
import { appRouter } from "@/server/trpc/router";
import type { inferRouterInputs } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedIdleDreamTask } from "../helpers/idle-dream-wake";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import { seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { projectGitEnvelope as envelopeForProject } from "../helpers/secrets";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
const runtimeFixture = currentRuntimeConnectionMock(runtimeConnection);

type Caller = ReturnType<typeof appRouter.createCaller>;
type SeedInput = inferRouterInputs<AppRouter>["e2e"]["seedBehavioralScenario"];
type Scenario = Omit<SeedInput, "accountId">;

const coordinatorRole = (): Scenario["roles"][number] => ({
  name: "Coordinator",
  description: "Coordinates the task",
  systemPrompt: "Coordinate the task.",
  adapter: "opencode",
  model: "scripted/coordinator",
});

const scenarioTask = (): Scenario["tasks"][number] => ({
  slug: "behavioral-task",
  title: "Behavioral task",
  content: "Exercise the behavioral harness.",
  deliverable: "answer",
  requirePlanApproval: false,
  validationEffort: "off",
});

const baseScenario = (slug: string): Scenario => ({
  slug,
  roles: [
    coordinatorRole(),
    {
      name: "Validator",
      description: "Validates the result",
      systemPrompt: "Validate the result.",
      adapter: "opencode" as const,
      model: "scripted/validator",
      isValidator: true,
    },
  ],
  workflow: {
    name: "Behavioral",
    coordinatorRole: "Coordinator",
    roleNames: ["Validator"],
  },
  tasks: [scenarioTask()],
});

describe("e2e behavioral scenario fixtures", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let caller: Caller;
  let foreignCaller: Caller;
  let accountId: string;
  let userId: string;
  let foreignAccountId: string;

  beforeAll(async () => {
    vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation(
      runtimeFixture.authorityForRuntime,
    );
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
    runtimeCommand.mockImplementation(acceptRuntimeCommand);
    ({ db, pglite } = await createTestDatabase());
    const auth = await getAuth();
    const mine = await signUpAndCreateOrganization({
      auth,
      email: "behavioral-fixture@example.com",
      password: "password12345",
      handle: "behavioral-fixture",
      organizationHandle: "behavioral-fixture-org",
    });
    accountId = mine.organizationId;
    userId = mine.userId;
    const ctx = await createTRPCContext(mine.headers);
    ctx.db = db;
    caller = appRouter.createCaller(ctx);

    const foreign = await signUpAndCreateOrganization({
      auth,
      email: "behavioral-foreign@example.com",
      password: "password12345",
      handle: "behavioral-foreign",
      organizationHandle: "behavioral-foreign-org",
    });
    foreignAccountId = foreign.organizationId;
    const foreignCtx = await createTRPCContext(foreign.headers);
    foreignCtx.db = db;
    foreignCaller = appRouter.createCaller(foreignCtx);
    vi.stubEnv("E2E_DB", "pglite");
  });

  afterEach(() => {
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });

  it("gates agent inspection before looking up a project or task", async () => {
    vi.stubEnv("E2E_DB", "vitest");
    await expect(
      caller.e2e.agentRows({ projectId: "missing-project", taskId: "missing-task" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    vi.stubEnv("E2E_DB", "pglite");
  });

  it("projects only safe pending scalars for authorized targets, including cross-source input", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("pending-inspection"),
      tasks: [scenarioTask(), { ...scenarioTask(), slug: "other-source" }],
    });
    const foreign = await foreignCaller.e2e.seedBehavioralScenario({
      accountId: foreignAccountId,
      ...baseScenario("foreign-pending-inspection"),
    });
    const task = seeded.tasks[0];
    const source = seeded.tasks[1];
    const foreignTask = foreign.tasks[0];
    if (!task || !source || !foreignTask) throw new Error("inspection tasks missing");
    const owner = { projectId: seeded.projectId, taskId: task.id };
    expect(await caller.e2e.agentRows(owner)).toEqual({
      agents: [],
      pendingInputs: [],
      systemInputKinds: [],
    });
    await expect(foreignCaller.e2e.agentRows(owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.e2e.agentRows({ ...owner, taskId: foreignTask.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Task not found",
    });
    await expect(
      caller.e2e.agentRows({ projectId: foreign.projectId, taskId: foreignTask.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const makeAgent = async (taskId: string, roleId: string | undefined) => {
      if (!roleId) throw new Error("inspection role missing");
      const [agent] = await db
        .insert(agents)
        .values({
          taskId,
          roleId,
          wireName: "coordinator",
          state: "idle",
          agentConfig: { type: "opencode", model: "scripted/coordinator" },
          worktreePath: "",
          branchName: "",
        })
        .returning();
      if (!agent) throw new Error("inspection agent missing");
      return agent;
    };
    const owned = await makeAgent(task.id, seeded.roleIds.Coordinator);
    const outsider = await makeAgent(foreignTask.id, foreign.roleIds.Coordinator);
    const enqueue = async (
      id: string,
      taskId: string,
      targetAgentId: number,
      refId: string | null,
    ) => {
      const inserted = await db.transaction((tx) =>
        insertPendingAgentInput(
          tx,
          {
            id,
            taskId,
            targetAgentId,
            kind: "review_notice",
            refId,
            payload: "private payload must not escape inspection",
            createdAt: new Date("2026-01-01T00:00:00Z"),
          },
          { emit: { kind: "review_notice" } },
        ),
      );
      expect(inserted.row?.id).toBe(id);
    };
    const prefix = ulid();
    const unclaimed = prefix + "-a";
    const claimed = prefix + "-b";
    await enqueue(claimed, source.id, owned.id, "safe-ref");
    await enqueue(unclaimed, task.id, owned.id, null);
    await enqueue(prefix + "-foreign", task.id, outsider.id, null);
    expect(
      await claimPendingInputDispatchRow(db, {
        id: claimed,
        deliveryAttemptId: crypto.randomUUID(),
        executionGeneration: owned.executionGeneration,
        spawnIncarnationId: crypto.randomUUID(),
      }),
    ).not.toBeNull();
    const projection = await caller.e2e.agentRows(owner);
    expect(projection.agents.map((agent) => agent.id)).toEqual([owned.id]);
    expect(projection.pendingInputs).toEqual([
      {
        id: unclaimed,
        targetAgentId: owned.id,
        kind: "review_notice",
        refId: null,
        claimed: false,
      },
      {
        id: claimed,
        targetAgentId: owned.id,
        kind: "review_notice",
        refId: "safe-ref",
        claimed: true,
      },
    ]);
    for (const row of projection.pendingInputs) {
      expect(Object.keys(row).sort()).toEqual(["claimed", "id", "kind", "refId", "targetAgentId"]);
    }
    expect((await caller.e2e.agentRows({ ...owner, taskId: source.id })).pendingInputs).toEqual([]);
  });

  it("gates the seed before database work", async () => {
    vi.stubEnv("E2E_DB", "vitest");
    await expect(
      caller.e2e.seedBehavioralScenario({ accountId, ...baseScenario("gate-refusal") }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      caller.e2e.dispatchTaskEffects({
        projectId: "missing-project",
        taskId: "missing-task",
        kinds: ["db_repair"],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.e2e.dispatchTaskEffects({
        projectId: "missing-project",
        taskId: "missing-task",
        kinds: ["result_publish"],
        observe: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const retryOwner = { projectId: "missing-project", taskId: "missing-task", agentId: 1 };
    await expect(
      caller.e2e.advanceAgentRetry({
        ...retryOwner,
        seconds: 30,
        expectedRetryNotBefore: new Date(),
        expectedExecutionGeneration: 0,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.e2e.requestAgentRetryPass(retryOwner)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.e2e.agentRetryPassReceipt({
        ...retryOwner,
        passFence: {
          requestId: "missing",
          runtimeId: "runtime",
          connectionId: "connection",
          connectionSeq: 1,
          requestedSeq: 1,
          requestedAt: new Date(),
          excludedLeaseToken: null,
        },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.e2e.ageAgentSpawn({
        projectId: "missing-project",
        taskId: "missing-task",
        agentId: 1,
        seconds: 91,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.e2e.runIdleRestPass({
        projectId: "missing-project",
        agentId: 1,
        idleNow: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.e2e.runConversationRetention({
        projectId: "missing-project",
        taskId: "missing-task",
        now: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    vi.stubEnv("E2E_DB", "pglite");
  });

  it("gates goal nudge aging before checking project or task existence", async () => {
    try {
      vi.stubEnv("E2E_DB", "vitest");
      await expect(
        caller.e2e.ageGoalIdleNudge({
          projectId: "missing-project",
          taskId: "missing-task",
          seconds: 1801,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.e2e.dispatchTaskEffects({
          projectId: "missing-project",
          taskId: "missing-task",
          kinds: ["goal_reached_publish", "goal_cascade", "goal_child_replacement_retire"],
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      vi.stubEnv("E2E_DB", "pglite");
    }
  });

  it.each([0, -1, 1.5, 86_401, Number.NaN])(
    "refuses invalid goal nudge aging seconds %s",
    async (seconds) => {
      await expect(
        caller.e2e.ageGoalIdleNudge({
          projectId: "missing-project",
          taskId: "missing-task",
          seconds,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    },
  );

  it("requires account membership", async () => {
    await expect(
      caller.e2e.seedBehavioralScenario({
        accountId: foreignAccountId,
        ...baseScenario("cross-account-refusal"),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  const refusalCases: {
    label: string;
    patch: Partial<Scenario>;
    message: string;
  }[] = [
    {
      label: "repo-less code task",
      patch: {
        tasks: [
          {
            ...scenarioTask(),
            deliverable: "code",
          },
        ],
      },
      message: "Code tasks require a project with a repository",
    },
    {
      label: "Manager role collision",
      patch: {
        roles: [
          {
            ...coordinatorRole(),
            name: "Manager",
          },
        ],
      },
      message: "conflicts with the project's Manager role",
    },
    {
      label: "undeclared memory kind",
      patch: {
        memories: [
          {
            kind: "missing-kind",
            description: "Missing kind",
            content: "This must be refused.",
          },
        ],
      },
      message: 'Memory kind "missing-kind" is not declared',
    },
    {
      label: "coordinator in roleNames",
      patch: {
        workflow: {
          ...baseScenario("unused").workflow,
          roleNames: ["Coordinator", "Validator"],
        },
      },
      message: "Workflow roleNames must exclude coordinatorRole",
    },
  ];

  it.each(refusalCases)("refuses $label", async ({ label, patch, message }) => {
    const scenario = {
      ...baseScenario(`refusal-${label.toLowerCase().replaceAll(" ", "-")}`),
      ...patch,
    };
    await expect(caller.e2e.seedBehavioralScenario({ accountId, ...scenario })).rejects.toThrow(
      message,
    );
  });

  it("persists a non-Off validation effort on an Other task", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("other-validation-effort"),
      tasks: [{ ...scenarioTask(), validationEffort: "light" }],
    });
    const [task] = seeded.tasks;
    if (!task) throw new Error("seeded task missing");
    const [row] = await db
      .select({ validationEffort: tasks.validationEffort })
      .from(tasks)
      .where(eq(tasks.id, task.id));
    expect(row?.validationEffort).toBe("light");
  }, 120_000);

  it("surfaces validator constraints from workflow creation", async () => {
    const scenario = baseScenario("validator-constraint");
    scenario.roles = scenario.roles.map((role, index) =>
      index === 0 ? { ...role, isValidator: true } : role,
    );
    await expect(caller.e2e.seedBehavioralScenario({ accountId, ...scenario })).rejects.toThrow(
      /coordinator.*validator/i,
    );
  });

  it("seeds a complete scenario and resolves every returned id", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("happy-scenario"),
      memoryKinds: [{ name: "behavior", description: "Behavioral test memories" }],
      documentKinds: [
        { name: "brief", description: "Behavioral test briefs" },
        { name: "canvas", description: "The reserved kind is accepted as an explicit fixture" },
      ],
      documents: [
        { title: "Scenario brief", kind: "brief", body: "Run the scripted flow." },
        { title: "Scenario scratchpad", kind: "canvas", body: "Track the scripted flow." },
      ],
      memories: [
        {
          kind: "behavior",
          description: "nebulaquartz scripted discovery marker",
          content: "The scripted agent follows the scenario exactly.",
        },
      ],
    });

    expect((await caller.project.list()).some((project) => project.id === seeded.projectId)).toBe(
      true,
    );
    await expect(
      caller.role.get({ projectId: seeded.projectId, id: seeded.managerRoleId }),
    ).resolves.toMatchObject({ id: seeded.managerRoleId, name: "Manager" });
    for (const id of Object.values(seeded.roleIds)) {
      await expect(caller.role.get({ projectId: seeded.projectId, id })).resolves.toMatchObject({
        id,
      });
    }
    await expect(
      caller.workflow.get({ projectId: seeded.projectId, id: seeded.workflowId }),
    ).resolves.toMatchObject({ id: seeded.workflowId });

    const memoryKinds = await caller.memory.kinds({ projectId: seeded.projectId });
    expect(new Set(memoryKinds.map((kind) => kind.id))).toEqual(
      new Set(Object.values(seeded.memoryKindIds)),
    );
    const documentKinds = await caller.document.kinds({ projectId: seeded.projectId });
    expect(Object.keys(seeded.documentKindIds).sort()).toEqual(["brief", "canvas", "general"]);
    expect(new Set(documentKinds.map((kind) => kind.id))).toEqual(
      new Set(Object.values(seeded.documentKindIds)),
    );
    for (const id of seeded.documentIds) {
      await expect(
        caller.document.get({ projectId: seeded.projectId, documentId: id }),
      ).resolves.toMatchObject({ id });
    }
    for (const id of seeded.memoryIds) {
      await expect(caller.memory.get({ projectId: seeded.projectId, id })).resolves.toMatchObject({
        id,
      });
    }
    for (const task of seeded.tasks) {
      await expect(
        caller.task.get({ projectId: seeded.projectId, id: task.id }),
      ).resolves.toMatchObject(task);
    }

    const found = await caller.memory.list({
      projectId: seeded.projectId,
      query: "nebulaquartz",
      limit: 20,
      offset: 0,
    });
    const memory = found.items.find((row) => row.id === seeded.memoryIds[0]);
    expect(memory).toMatchObject({ description: "nebulaquartz scripted discovery marker" });
    await expect(
      caller.memory.getBySeq({ projectId: seeded.projectId, seq: memory?.seq ?? -1 }),
    ).resolves.toMatchObject({ id: seeded.memoryIds[0] });
  }, 120_000);

  it("seeds goal children through relations without goal queues or child membership", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("relation-goal-children"),
      repo: {
        repoUrl: "https://gitlab.example.test/fixture/goal-children",
        gitProvider: "gitlab",
        forgeRepoId: "7",
        defaultBranch: "main",
      },
    });

    const goal = await caller.e2e.seedGoalWithChildren({
      projectId: seeded.projectId,
      childStatuses: ["created", "running"],
      baseBranch: "goal/main",
    });

    const children = await db.select().from(tasks).where(eq(tasks.goalTaskId, goal.goalTaskId));
    expect(children.map(({ id }) => id).sort()).toEqual([...goal.childTaskIds].sort());
    expect(children).toHaveLength(2);
    const { defaultRemoteId } = await caller.projectRemotes.get({
      accountId,
      projectId: seeded.projectId,
    });
    expect(defaultRemoteId).not.toBeNull();
    for (const child of children) {
      expect(child).toMatchObject({
        relatedTaskId: goal.goalTaskId,
        remoteId: defaultRemoteId,
        baseBranch: "goal/main",
        goalTaskId: goal.goalTaskId,
      });
    }
  });

  it("dispatches only allowed task-scoped effects and returns one row per effect", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-scenario"),
    });
    const foreign = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-foreign"),
    });
    const task = seeded.tasks[0];
    const foreignTask = foreign.tasks[0];
    if (!task || !foreignTask) throw new Error("seeded task missing");
    await expect(
      caller.e2e.dispatchTaskEffects({
        projectId: seeded.projectId,
        taskId: task.id,
        kinds: ["runtime_input"],
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.e2e.dispatchTaskEffects({
        projectId: seeded.projectId,
        taskId: foreignTask.id,
        kinds: ["db_repair"],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.e2e.dispatchTaskEffects({
        projectId: seeded.projectId,
        taskId: foreignTask.id,
        kinds: ["result_publish"],
        observe: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const effectIds = [ulid(), ulid()];
    await db.insert(taskEffects).values(
      effectIds.map((id, index) => ({
        id,
        taskId: task.id,
        effectKind: "db_repair" as const,
        target: `fixture-${String(index)}`,
        originCycle: 1,
        payload: { repairKey: `behavioral_fixture_${String(index)}` },
      })),
    );
    const swept = await caller.e2e.dispatchTaskEffects({
      projectId: seeded.projectId,
      taskId: task.id,
      kinds: ["db_repair"],
    });
    expect(swept).toHaveLength(2);
    expect(new Set(swept.map((effect) => effect.id))).toEqual(new Set(effectIds));
    expect(swept.every((effect) => effect.kind === "db_repair")).toBe(true);
  });

  it("seeds repository-backed tasks before runtime admission with real git enabled", async () => {
    const previousRealGit = process.env.UNC_E2E_REAL_GIT;
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    const previousCommands = vi.mocked(sendRuntimeCommand).mock.calls.length;
    try {
      const spec = baseScenario("pre-admission-repository");
      const seeded = await caller.e2e.seedBehavioralScenario({
        accountId,
        ...spec,
        repo: {
          repoUrl: "https://gitlab.example.test/fixture/pre-admission",
          defaultBranch: "main",
          gitProvider: "gitlab",
          forgeRepoId: "1",
          gitToken: "pre-admission-fixture-token",
        },
        extraWorkflows: [{ ...spec.workflow, name: "Goal", isGoalWorkflow: true }],
        tasks: [
          { ...scenarioTask(), deliverable: "code" },
          { ...scenarioTask(), deliverable: "code", quick: true },
          { ...scenarioTask(), deliverable: "code", workflow: "Goal" },
        ],
      });
      const { defaultRemoteId, remotes } = await caller.projectRemotes.get({
        accountId,
        projectId: seeded.projectId,
      });
      const [remote] = remotes;
      if (!remote) throw new Error("Missing exact fixture repository");
      expect(defaultRemoteId).toBe(remote.id);
      expect(remote).toMatchObject({
        repoUrl: "https://gitlab.example.test/fixture/pre-admission",
        defaultBranch: "main",
        gitProvider: "gitlab",
        forgeRepoId: "1",
        state: "attached",
        isDefault: true,
      });
      const rows = await db.select().from(tasks).where(eq(tasks.projectId, seeded.projectId));
      expect(rows).toHaveLength(3);
      for (const row of rows)
        expect(row).toMatchObject({ runtimeId: null, remoteId: remote.id, baseBranch: "main" });
      expect(rows.find((row) => row.id === seeded.tasks[2]?.id)?.kind).toBe("goal");
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(previousCommands);
      expect(
        await db
          .select()
          .from(projectWebhookRegistrations)
          .where(eq(projectWebhookRegistrations.remoteId, remote.id)),
      ).toHaveLength(0);
      const envelope = await envelopeForProject(db, seeded.projectId);
      expect(envelope).toMatchObject({
        v: 2,
        bind: gitTransportTokenBinding(remote.repoUrl),
      });
      expect(JSON.stringify(envelope)).not.toContain("pre-admission-fixture-token");
    } finally {
      vi.stubEnv("UNC_E2E_REAL_GIT", previousRealGit);
    }
  });

  it("preserves custom bases on goal and regular quick-created tasks", async () => {
    const spec = baseScenario("quick-goal-bases");
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...spec,
      repo: {
        repoUrl: "https://gitlab.example.test/fixture/repository",
        defaultBranch: "main",
        gitProvider: "gitlab",
        forgeRepoId: "1",
        gitToken: "fixture-token",
      },
      extraWorkflows: [{ ...spec.workflow, name: "Goal", isGoalWorkflow: true }],
      tasks: [
        {
          ...scenarioTask(),
          content: "Start a custom goal",
          workflow: "Goal",
          deliverable: "code",
          baseBranch: "goal/custom-base",
        },
        {
          ...scenarioTask(),
          content: "Start a regular quick task",
          quick: true,
          deliverable: "code",
          baseBranch: "release/custom-base",
        },
        {
          ...scenarioTask(),
          content: "Answer without a branch",
          quick: true,
          baseBranch: "ignored-for-answers",
        },
      ],
    });
    const rows = await db.select().from(tasks).where(eq(tasks.projectId, seeded.projectId));
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.id === seeded.tasks[0]?.id)).toMatchObject({
      kind: "goal",
      baseBranch: "goal/custom-base",
      brief: "Start a custom goal",
      title: "",
      content: "",
    });
    expect(rows.find((row) => row.id === seeded.tasks[1]?.id)).toMatchObject({
      kind: "regular",
      baseBranch: "release/custom-base",
      brief: "Start a regular quick task",
      title: "",
      content: "",
    });
    expect(rows.find((row) => row.id === seeded.tasks[2]?.id)?.baseBranch).toBeNull();
  });

  it.each(["", "b".repeat(257)])(
    "rejects invalid seed baseBranch length %s",
    async (baseBranch) => {
      await expect(
        caller.e2e.seedBehavioralScenario({
          accountId,
          ...baseScenario("invalid-base"),
          tasks: [{ ...scenarioTask(), quick: true, baseBranch }],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    },
  );

  it("ages only idle-nudge SystemInput timestamps on the authorized exact goal", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("goal-nudge-aging"),
    });
    const regular = seeded.tasks[0];
    if (!regular) throw new Error("Regular task missing");
    const goal = {
      id: (
        await caller.e2e.seedGoalWithChildren({
          projectId: seeded.projectId,
          childStatuses: [],
          baseBranch: null,
        })
      ).goalTaskId,
    };
    const otherGoal = {
      id: (
        await caller.e2e.seedGoalWithChildren({
          projectId: seeded.projectId,
          childStatuses: [],
          baseBranch: null,
        })
      ).goalTaskId,
    };
    const owner = { projectId: seeded.projectId, taskId: goal.id };
    const stamp = new Date("2026-01-01T00:00:00.000Z");
    const nudge = (taskId: string, eventType = "SystemInput") => ({
      id: mintTaskEventId(),
      taskId,
      eventType,
      source: "system" as const,
      createdAt: stamp,
      payload: {
        type: "SystemInput" as const,
        kind: "goal_idle_nudge" as const,
        text: "Triage the goal.",
      },
    });
    const first = nudge(goal.id);
    const second = nudge(goal.id);
    const unrelatedKind = {
      ...nudge(goal.id),
      payload: {
        type: "SystemInput" as const,
        kind: "unsubmitted_result_nudge" as const,
        text: "Submit the Result.",
      },
    };
    const unrelatedType = nudge(goal.id, "OtherEvent");
    const other = nudge(otherGoal.id);
    const regularEvent = nudge(regular.id);
    await db
      .insert(events)
      .values([first, second, unrelatedKind, unrelatedType, other, regularEvent]);
    const before = await db
      .select()
      .from(events)
      .where(eq(events.taskId, goal.id))
      .orderBy(events.id);
    const tasksBefore = await db.select().from(tasks).where(eq(tasks.projectId, seeded.projectId));
    await expect(
      foreignCaller.e2e.ageGoalIdleNudge({ ...owner, seconds: 1801 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const foreign = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("aging-other-project"),
    });
    await expect(
      caller.e2e.ageGoalIdleNudge({ ...owner, projectId: foreign.projectId, seconds: 1801 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.e2e.ageGoalIdleNudge({ ...owner, taskId: regular.id, seconds: 1801 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.e2e.ageGoalIdleNudge({ ...owner, taskId: ulid(), seconds: 1801 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await db.select().from(events).where(eq(events.taskId, goal.id)).orderBy(events.id),
    ).toEqual(before);
    const aged = await caller.e2e.ageGoalIdleNudge({ ...owner, seconds: 1801 });
    expect(aged.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [first, second].map(({ id }) => ({ id, createdAt: new Date(stamp.getTime() - 1_801_000) })),
    );
    const rows = await db
      .select()
      .from(events)
      .where(eq(events.taskId, goal.id))
      .orderBy(events.id);
    expect(rows).toEqual(
      before.map((row) =>
        [first.id, second.id].includes(row.id)
          ? { ...row, createdAt: new Date(stamp.getTime() - 1_801_000) }
          : row,
      ),
    );
    for (const untouched of [other, regularEvent]) {
      const [row] = await db.select().from(events).where(eq(events.id, untouched.id));
      expect(row?.createdAt).toEqual(stamp);
    }
    // Aging also arms the goal's quiescence pass, which observes the elapsed throttle.
    const tasksAfter = await db.select().from(tasks).where(eq(tasks.projectId, seeded.projectId));
    expect(tasksAfter.find((row) => row.id === goal.id)?.quiescenceDueAt).toBeInstanceOf(Date);
    expect(
      tasksAfter.map((row) => (row.id === goal.id ? { ...row, quiescenceDueAt: null } : row)),
    ).toEqual(tasksBefore);
    expect(
      await caller.e2e.ageGoalIdleNudge({ ...owner, taskId: otherGoal.id, seconds: 1 }),
    ).toEqual([{ id: other.id, createdAt: new Date(stamp.getTime() - 1000) }]);
  });

  it("returns an empty aging observation for a goal with no idle nudges", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("goal-no-idle-nudges"),
    });
    const task = {
      id: (
        await caller.e2e.seedGoalWithChildren({
          projectId: seeded.projectId,
          childStatuses: [],
          baseBranch: null,
        })
      ).goalTaskId,
    };
    await expect(
      caller.e2e.ageGoalIdleNudge({ projectId: seeded.projectId, taskId: task.id, seconds: 86400 }),
    ).resolves.toEqual([]);
  });

  it("accepts twelve dispatch kinds together and rejects an oversized list", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("all-effect-kinds"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("Effect task missing");
    const owner = { projectId: seeded.projectId, taskId: task.id };
    const kinds = [
      "result_publish",
      "runtime_stop",
      "runtime_wake",
      "db_repair",
      "worktree_cleanup",
      "task_data_purge",
      "result_member_merge",
      "provider_merge_reconcile",
      "goal_reached_publish",
      "goal_cascade",
      "goal_child_replacement_retire",
      "result_document_apply",
    ] as const;
    await expect(caller.e2e.dispatchTaskEffects({ ...owner, kinds: [...kinds] })).resolves.toEqual(
      [],
    );
    await expect(
      caller.e2e.dispatchTaskEffects({ ...owner, kinds: [...kinds, "db_repair"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it.each(["goal_reached_publish", "goal_cascade", "goal_child_replacement_retire"] as const)(
    "dispatches and observes %s only on the requested task",
    async (kind) => {
      const seeded = await caller.e2e.seedBehavioralScenario({
        accountId,
        ...baseScenario(`effect-${kind.replaceAll("_", "-")}`),
        tasks: [scenarioTask(), { ...scenarioTask(), slug: "unrelated-effect-task" }],
      });
      const [task, other] = seeded.tasks;
      if (!task || !other) throw new Error("Effect tasks missing");
      let originKey: string | undefined;
      if (kind === "goal_cascade") {
        await caller.e2e.setTaskStatePreset({
          projectId: seeded.projectId,
          taskId: task.id,
          preset: "closed_abandoned",
        });
        const [closure] = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, task.id), eq(events.eventType, "TaskCancelled")));
        if (!closure) throw new Error("Cascade closure missing");
        originKey = `lifecycle:${closure.id}`;
      }
      const id = ulid();
      const otherId = ulid();
      await db.insert(taskEffects).values(
        [id, otherId].map((effectId, index) => ({
          id: effectId,
          taskId: index === 0 ? task.id : other.id,
          effectKind: kind,
          target: "goal-fixture",
          originCycle: 1,
          ...(index === 0 && originKey !== undefined ? { originKey } : {}),
        })),
      );
      const handler = vi.spyOn(EFFECT_HANDLERS, kind).mockReturnValue({ outcome: "succeeded" });
      try {
        const owner = { projectId: seeded.projectId, taskId: task.id, kinds: [kind] };
        await expect(foreignCaller.e2e.dispatchTaskEffects(owner)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        expect(await caller.e2e.dispatchTaskEffects({ ...owner, observe: true })).toMatchObject([
          { id, kind, state: "pending" },
        ]);
        expect(handler).not.toHaveBeenCalled();
        expect(await caller.e2e.dispatchTaskEffects(owner)).toMatchObject([
          { id, kind, state: "succeeded" },
        ]);
        expect(handler).toHaveBeenCalledOnce();
        expect(handler.mock.calls[0]?.[0].id).toBe(id);
        const [untouched] = await db.select().from(taskEffects).where(eq(taskEffects.id, otherId));
        expect(untouched).toMatchObject({ state: "pending", leaseToken: null, attempts: 0 });
      } finally {
        handler.mockRestore();
      }
    },
  );

  it("dispatches task-scoped worktree cleanup", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-cleanup"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: task.id,
      effectKind: "worktree_cleanup",
      target: "missing-owner",
      originCycle: 1,
    });
    const effects = await caller.e2e.dispatchTaskEffects({
      projectId: seeded.projectId,
      taskId: task.id,
      kinds: ["worktree_cleanup"],
      timeoutMs: 1000,
    });
    expect(effects).toMatchObject([{ id, kind: "worktree_cleanup", state: "dead" }]);
  });

  it("observes publication retry state without claiming due work or sweeping expired leases", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-observe"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const availableAt = new Date(Date.now() - 60_000);
    const retryNotBefore = new Date(Date.now() + 60_000);
    const publicationId = ulid();
    const publicationOrigin = `effect:${publicationId}`;
    const expiredId = ulid();
    const dueId = ulid();
    await db.insert(taskEffects).values([
      {
        id: publicationId,
        taskId: task.id,
        effectKind: "result_publish",
        target: "publication",
        originKey: publicationOrigin,
        originCycle: 1,
        resultPublishStage: "pr_lookup",
        resultPublishCallAttempts: 1,
        retryAttempts: 3,
        attempts: 4,
        availableAt,
        retryNotBefore,
        lastError: "provider unavailable",
      },
      {
        id: expiredId,
        taskId: task.id,
        effectKind: "provider_merge_reconcile",
        target: "expired-merge",
        originCycle: 1,
        state: "leased",
        leaseToken: "scheduler-token",
        leaseExpiresAt: availableAt,
      },
      {
        id: dueId,
        taskId: task.id,
        effectKind: "result_member_merge",
        target: "due-merge",
        originCycle: 1,
        availableAt,
      },
    ]);
    const before = await db.select().from(taskEffects).where(eq(taskEffects.taskId, task.id));
    const effects = await caller.e2e.dispatchTaskEffects({
      projectId: seeded.projectId,
      taskId: task.id,
      kinds: [
        "result_publish",
        "runtime_stop",
        "runtime_wake",
        "db_repair",
        "worktree_cleanup",
        "result_member_merge",
        "provider_merge_reconcile",
      ],
      observe: true,
    });
    expect(effects).toHaveLength(3);
    expect(effects.find((effect) => effect.id === publicationId)).toEqual({
      id: publicationId,
      kind: "result_publish",
      originKey: publicationOrigin,
      target: "publication",
      state: "pending",
      attemptState: null,
      resultPublishStage: "pr_lookup",
      retryAttempts: 3,
      attempts: 4,
      availableAt,
      retryNotBefore,
      lastError: "provider unavailable",
      leaseToken: null,
      leaseExpiresAt: null,
    });
    expect(effects.find((effect) => effect.id === expiredId)?.state).toBe("leased");
    expect(effects.find((effect) => effect.id === dueId)?.state).toBe("pending");
    expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, task.id))).toEqual(
      before,
    );
    await expect(
      caller.e2e.dispatchTaskEffects({
        projectId: seeded.projectId,
        taskId: task.id,
        kinds: ["result_publish"],
        observe: true,
        limit: 1,
      }),
    ).resolves.toHaveLength(1);
  });

  it("holds publication claims until the task's E2E hold is released", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-publication-hold"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const owner = { projectId: seeded.projectId, taskId: task.id };
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: task.id,
      effectKind: "result_publish",
      target: "publication",
      originCycle: 1,
      resultPublishStage: "pr_lookup",
      resultPublishCallAttempts: 1,
    });
    const handler = vi.spyOn(EFFECT_HANDLERS, "result_publish").mockReturnValue({
      outcome: "succeeded",
    });
    try {
      await expect(caller.e2e.setResultPublishHold({ ...owner, hold: true })).resolves.toEqual({
        held: true,
      });
      const options = { effectIds: [id], limit: 1 };
      expect(await runEffectSweep(db, options)).toMatchObject({ claimed: 0 });
      expect(await claimEffects(db, { ...options, lane: "db" })).toEqual([]);
      expect(handler).not.toHaveBeenCalled();
      await expect(
        caller.e2e.dispatchTaskEffects({ ...owner, kinds: ["result_publish"], observe: true }),
      ).resolves.toMatchObject([
        { id, state: "pending", leaseToken: null, leaseExpiresAt: null, retryAttempts: 0 },
      ]);
      await caller.e2e.setResultPublishHold({ ...owner, hold: false });
      expect(await runEffectSweep(db, options)).toMatchObject({ claimed: 1, completed: 1 });
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      setResultPublishHoldForE2e(task.id, false);
      handler.mockRestore();
    }
  });

  it("gates publication holds on E2E mode and task ownership", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-publication-hold-access"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const input = { projectId: seeded.projectId, taskId: task.id, hold: true };
    await expect(foreignCaller.e2e.setResultPublishHold(input)).rejects.toThrow();
    await expect(caller.e2e.setResultPublishHold({ ...input, taskId: ulid() })).rejects.toThrow(
      "Task not found",
    );
    try {
      setResultPublishHoldForE2e(task.id, true);
      vi.stubEnv("E2E_DB", "vitest");
      expect(heldResultPublishTasksForE2e()).toEqual([]);
      expect(() => {
        setResultPublishHoldForE2e(task.id, true);
      }).toThrow("E2E-only Result publication hold");
      await expect(caller.e2e.setResultPublishHold(input)).rejects.toThrow();
    } finally {
      vi.stubEnv("E2E_DB", "pglite");
      setResultPublishHoldForE2e(task.id, false);
    }
  });

  it.each([true, false])("waits for the leased agent data removal (done: %s)", async (done) => {
    const f = await seedIdleDreamTask(db, { accountId, userId }, 0);
    const createdAt = new Date();
    const removal = { agentId: f.coordinator.id, runtimeId: f.runtimeId, scope: "agent" as const };
    const futureAt = new Date(createdAt.getTime() + 60_000);
    if (!f.worker) throw new Error("worker missing");
    const future = { ...removal, agentId: f.worker.id };
    await db
      .insert(agentDataRemovals)
      .values([
        { ...removal, createdAt, retryAt: createdAt },
        ...(done ? [] : [{ ...future, createdAt, retryAt: futureAt }]),
      ]);
    await db
      .update(runtimes)
      .set({ worktreeSweepDueAt: futureAt })
      .where(eq(runtimes.id, f.runtimeId));
    const attempts: number[] = [];
    runtimeCommand.mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type !== "RemoveAgent") return ack;
      attempts.push(args[1].agentId);
      return { ...ack, result: done ? { done } : { done, error: "workspace is busy" } };
    });
    const localSessions = [
      { runtimeId: f.runtimeId, connectionId: `test:${f.runtimeId}`, activeConnectionSeq: 1 },
    ];
    let time = 0;
    const wait = vi.fn(async (ms: number) => {
      time += ms;
      const [lease] = await claimDueWakeups(db, { lane: "service", localSessions, limit: 1 });
      if (!lease) throw new Error("missing service wakeup");
      await runRuntimeServicePass(lease, { db });
    });
    const result = await settleTaskAgentDataRemovalsAndWait(
      db,
      { taskId: f.taskId, timeoutMs: 50 },
      { now: () => time, wait },
    );
    expect(wait).toHaveBeenCalledExactlyOnceWith(50);
    expect(attempts).toEqual([removal.agentId]);
    if (done) {
      expect(result.remaining).toEqual([]);
      await expect(
        caller.e2e.settleTaskAgentDataRemovals({ projectId: f.projectId, taskId: f.taskId }),
      ).resolves.toEqual({ remaining: [] });
    } else {
      const [failed, untouched] = result.remaining;
      expect(result.remaining).toHaveLength(2);
      expect(failed).toMatchObject({ ...removal, createdAt, lastError: "workspace is busy" });
      expect(failed?.attemptedAt).toBeInstanceOf(Date);
      expect(failed?.retryAt.getTime()).toBeGreaterThan(futureAt.getTime());
      expect(untouched).toEqual({
        ...future,
        createdAt,
        retryAt: futureAt,
        attemptedAt: null,
        lastError: null,
      });
    }
  });

  it("observes only the requested task's agent data removals without waking the service lane", async () => {
    const f = await seedIdleDreamTask(db, { accountId, userId }, 0);
    const other = await seedIdleDreamTask(db, { accountId, userId }, 0);
    const at = new Date();
    const due = { createdAt: at, retryAt: at, attemptedAt: null, lastError: null };
    const removal = {
      ...due,
      agentId: f.coordinator.id,
      runtimeId: f.runtimeId,
      scope: "checkout" as const,
    };
    const wrongRuntime = { ...removal, runtimeId: other.runtimeId };
    await db
      .insert(agentDataRemovals)
      .values([removal, wrongRuntime, { ...removal, agentId: other.coordinator.id }]);
    const readWakeups = () =>
      db
        .select()
        .from(schedulerServiceWakeups)
        .where(eq(schedulerServiceWakeups.runtimeId, f.runtimeId));
    const before = await readWakeups();
    const owner = { projectId: f.projectId, taskId: f.taskId };
    const observed = await caller.e2e.settleTaskAgentDataRemovals({ ...owner, observe: true });
    expect(observed.remaining).toHaveLength(2);
    expect(observed.remaining).toEqual(expect.arrayContaining([removal, wrongRuntime]));
    await expect(
      caller.e2e.settleTaskAgentDataRemovals({ ...owner, taskId: other.taskId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Task not found" });
    await expect(foreignCaller.e2e.settleTaskAgentDataRemovals(owner)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await readWakeups()).toEqual(before);
  });

  it("applies the completed-task removal receipt before clearing the agent's runtime binding", async () => {
    const { runtimeId } = await createTestRuntime(db, { accountId });
    const { runtimeId: replacementRuntimeId } = await createTestRuntime(db, { accountId });
    const f = await scaffoldTask(db, {
      accountId,
      userId,
      taskStatus: "completed",
      coordinatorState: "unknown",
      withWorker: false,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    await db
      .update(agents)
      .set({ sessionId: "retained-session" })
      .where(eq(agents.id, f.coordinator.id));
    await db.insert(agentDataRemovals).values({
      agentId: f.coordinator.id,
      runtimeId,
      scope: "agent",
    });
    const owner = { projectId: f.projectId, taskId: f.taskId };
    await expect(
      caller.e2e.retireCoordinatorFixture({
        ...owner,
        coordinatorAgentId: f.coordinator.id,
        replacementRuntimeId,
      }),
    ).resolves.toMatchObject({ ok: true, retiredAgentIds: [f.coordinator.id] });
    await expect(
      caller.e2e.settleTaskAgentDataRemovals({ ...owner, observe: true }),
    ).resolves.toEqual({ remaining: [] });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    expect(agent).toMatchObject({ runtimeId: null, pid: null, worktreePath: "", sessionId: null });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
    expect(task?.runtimeId).toBe(replacementRuntimeId);
  });

  it("waits for a rearmed publication retry gate before dispatch and settlement", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-publication-retry"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: task.id,
      effectKind: "result_publish",
      target: "publication",
      originCycle: 1,
      resultPublishStage: "pr_lookup",
      resultPublishCallAttempts: 1,
    });
    const [claimed] = await claimEffects(db, { effectIds: [id], limit: 1 });
    if (!claimed) throw new Error("publication claim missing");
    await failEffect(db, {
      effect: claimed,
      leaseToken: claimed.leaseToken,
      error: "provider unavailable",
      reconciliation: null,
    });
    const [rearmed] = await rearmEffect(db, id, { reset: true });
    if (!rearmed?.retryNotBefore) throw new Error("publication retry gate missing");
    expect(rearmed.retryAttempts).toBe(1);
    expect(rearmed.availableAt).toEqual(rearmed.retryNotBefore);
    const gate = rearmed.retryNotBefore;
    const handler = vi.spyOn(EFFECT_HANDLERS, "result_publish").mockImplementation((effect) => {
      expect(Date.now()).toBeGreaterThanOrEqual(gate.getTime());
      expect(effect.retryAttempts).toBe(1);
      expect(effect.retryNotBefore).toEqual(gate);
      expect(effect.resultPublishStage).toBe("pr_lookup");
      return { outcome: "succeeded" };
    });
    try {
      const waiting = dispatchTaskEffectsAndWait(db, {
        taskId: task.id,
        kinds: ["result_publish"],
        limit: 8,
        timeoutMs: 5000,
      });
      await expect(waiting).resolves.toMatchObject([
        { id, kind: "result_publish", state: "succeeded", retryAttempts: 0, retryNotBefore: null },
      ]);
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      handler.mockRestore();
    }
  });

  it("reports a task effect already completed by the scheduler", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-completed"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const id = ulid();
    const originKey = `lifecycle:${ulid()}`;
    await db.insert(taskEffects).values({
      id,
      taskId: task.id,
      effectKind: "runtime_stop",
      runtimeId: "scheduler-runtime",
      agentId: "1",
      executionGeneration: 0,
      target: "completed-validator",
      originKey,
      originCycle: 1,
      state: "succeeded",
      attemptState: "acked",
    });
    await expect(
      caller.e2e.dispatchTaskEffects({
        projectId: seeded.projectId,
        taskId: task.id,
        kinds: ["runtime_stop"],
      }),
    ).resolves.toMatchObject([
      {
        id,
        kind: "runtime_stop",
        originKey,
        state: "succeeded",
        attemptState: "acked",
        lastError: null,
      },
    ]);
  });

  it("waits for a scheduler-leased task effect to settle", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-leased"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: task.id,
      effectKind: "runtime_stop",
      runtimeId: "scheduler-runtime",
      agentId: "1",
      executionGeneration: 0,
      target: "leased-validator",
      originCycle: 1,
      state: "leased",
      leaseToken: "scheduler-token",
      leaseExpiresAt: new Date(Date.now() + 30_000),
      attemptState: "dispatched",
      attempts: 1,
    });
    const wait = vi.fn(async () => {
      const [held] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(held).toMatchObject({ leaseToken: "scheduler-token", attempts: 1 });
      await db
        .update(taskEffects)
        .set({ state: "succeeded", attemptState: "acked", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, id));
    });
    await expect(
      dispatchTaskEffectsAndWait(
        db,
        { taskId: task.id, kinds: ["runtime_stop"], limit: 8 },
        {
          now: () => 0,
          wait,
        },
      ),
    ).resolves.toMatchObject([
      { id, kind: "runtime_stop", state: "succeeded", attemptState: "acked", lastError: null },
    ]);
    expect(wait).toHaveBeenCalledOnce();
  });

  it("fails a stuck scheduler lease with its effect state", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("effect-timeout"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const id = ulid();
    await db.insert(taskEffects).values({
      id,
      taskId: task.id,
      effectKind: "runtime_stop",
      runtimeId: "scheduler-runtime",
      agentId: "1",
      executionGeneration: 0,
      target: "stuck-validator",
      originCycle: 1,
      state: "leased",
      leaseToken: "scheduler-token",
      leaseExpiresAt: new Date(Date.now() + 30_000),
      attemptState: "dispatched",
      lastError: "waiting for runtime ACK",
    });
    let now = 0;
    const wait = vi.fn(() => {
      now = 100;
      return Promise.resolve();
    });
    await expect(
      dispatchTaskEffectsAndWait(
        db,
        { taskId: task.id, kinds: ["runtime_stop"], limit: 8, timeoutMs: 100 },
        {
          now: () => now,
          wait,
        },
      ),
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      message: `Task effects did not settle: ${id} runtime_stop state=leased attempt=dispatched lastError=waiting for runtime ACK`,
    });
    expect(wait).toHaveBeenCalledOnce();
  });

  it("seeds primary and extra collab workflows through production writers", async () => {
    const spec = baseScenario("collab-seed");
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...spec,
      workflow: { ...spec.workflow, isCollabWorkflow: true },
      extraWorkflows: [{ ...spec.workflow, name: "Extra-collab", isCollabWorkflow: true }],
      tasks: [scenarioTask(), { ...scenarioTask(), slug: "extra-chat", workflow: "Extra-collab" }],
    });
    const seededTasks = await db.select().from(tasks).where(eq(tasks.projectId, seeded.projectId));
    expect(seededTasks).toHaveLength(2);
    expect(
      seededTasks.every(
        (task) =>
          task.kind === "collab" &&
          task.deliveryCode === "not_required" &&
          !task.requirePlanApproval,
      ),
    ).toBe(true);
    const rows = await db.select().from(workflows).where(eq(workflows.projectId, seeded.projectId));
    expect(rows.filter((workflow) => workflow.isCollabWorkflow)).toHaveLength(2);
  });

  it("rests only the authorized exact agent while presence keeps real time", async () => {
    const seeded = await seedIdleDreamTask(db, { accountId, userId }, 0);
    const worker = seeded.worker;
    if (!worker) throw new Error("worker missing");
    const idleNow = new Date(Date.now() + IDLE_AGENT_PROCESS_TTL_MS + 1_000).toISOString();
    await expect(
      foreignCaller.e2e.runIdleRestPass({
        projectId: seeded.projectId,
        agentId: worker.id,
        idleNow,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const other = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("idle-other-project"),
    });
    await expect(
      caller.e2e.runIdleRestPass({ projectId: other.projectId, agentId: worker.id, idleNow }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db
      .update(agents)
      .set({ retryNotBefore: new Date(Date.now() + 50_000) })
      .where(eq(agents.id, worker.id));
    expect(
      await caller.e2e.runIdleRestPass({
        projectId: seeded.projectId,
        agentId: worker.id,
        idleNow,
      }),
    ).toMatchObject({ parked: false, reason: "not_eligible" });
    await db.update(agents).set({ retryNotBefore: null }).where(eq(agents.id, worker.id));
    const wire = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    expect(
      await caller.e2e.runIdleRestPass({
        projectId: seeded.projectId,
        agentId: worker.id,
        idleNow,
      }),
    ).toMatchObject({ parked: true, reason: "parked", effectIds: [expect.any(String)] });
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "StopAgent", agentId: String(worker.id) }),
    );
    const [stop] = await db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, seeded.taskId), eq(taskEffects.effectKind, "runtime_stop")),
      );
    expect(stop).toMatchObject({
      state: "succeeded",
      payload: { idleRest: { eligibilityAt: idleNow } },
    });
    expect(stop?.dispatchedAt).not.toBeNull();
    expect(stop?.availableAt.getTime()).toBeLessThan(new Date(idleNow).getTime());
    const owners = await db.select().from(agents).where(eq(agents.taskId, seeded.taskId));
    expect(owners.find((agent) => agent.id === worker.id)?.stopReason).toBe("idle_ttl");
    expect(owners.find((agent) => agent.id === seeded.coordinator.id)?.stopReason).toBeNull();
    expect(
      await caller.e2e.runIdleRestPass({
        projectId: seeded.projectId,
        agentId: worker.id,
        idleNow,
      }),
    ).toMatchObject({ parked: false, reason: "not_eligible" });
  });

  it.each(["idle_since", "turn_epoch", "retry_deadline"] as const)(
    "cancels injected idle rest when %s changes before the wire boundary",
    async (change) => {
      const seeded = await seedIdleDreamTask(db, { accountId, userId }, 0);
      const worker = seeded.worker;
      if (!worker) throw new Error("worker missing");
      const idleNow = new Date(Date.now() + IDLE_AGENT_PROCESS_TTL_MS + 1_000).toISOString();
      const wire = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await db
          .update(agents)
          .set(
            change === "idle_since"
              ? { runtimeIdleSince: new Date(seeded.idleSince.getTime() + 1) }
              : change === "turn_epoch"
                ? { turnEpoch: 2 }
                : { retryNotBefore: new Date(Date.now() + 50_000) },
          )
          .where(eq(agents.id, worker.id));
        await runSendBoundary(args, () => {
          wire(args[1]);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });

      const result = await caller.e2e.runIdleRestPass({
        projectId: seeded.projectId,
        agentId: worker.id,
        idleNow,
      });
      expect(result.parked).toBe(true);
      expect(wire).not.toHaveBeenCalled();
      const [stop] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, result.effectIds[0] ?? "missing"));
      expect(stop).toMatchObject({
        state: "dead",
        dispatchedAt: null,
        lastError: "runtime_stop owner or eligibility changed before dispatch",
      });
      const [owner] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(owner).toMatchObject({
        state: "idle",
        pid: 100 + worker.id,
        stopReason: null,
        intentionalStopAt: null,
      });
    },
  );

  it("claims, reaps and completes only the exact retained conversation on one clock", async () => {
    const spec = baseScenario("retention-scenario");
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...spec,
      workflow: { ...spec.workflow, isCollabWorkflow: true },
      tasks: [scenarioTask(), { ...scenarioTask(), slug: "other-retained" }],
    });
    const now = new Date();
    for (const task of seeded.tasks) {
      await caller.e2e.setTaskStatePreset({
        projectId: seeded.projectId,
        taskId: task.id,
        preset: "executing",
      });
      await db.update(tasks).set({ dormancyStartedAt: now }).where(eq(tasks.id, task.id));
      expect(
        await applyDormancyPark(db, { taskId: task.id, anchor: now, now, agents: [] }),
      ).toMatchObject({ parked: true });
    }
    const task = seeded.tasks[0];
    const other = seeded.tasks[1];
    if (!task || !other) throw new Error("retained tasks missing");
    const reapAt = new Date(now.getTime() + 91 * 86_400_000);
    const [unclaimed] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    if (!unclaimed) throw new Error("task missing");
    expect(await runConversationRetention(db, unclaimed, reapAt)).toBeNull();
    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, task.id), eq(events.eventType, "TaskCompleted"))),
    ).toHaveLength(0);
    await expect(
      foreignCaller.e2e.runConversationRetention({
        projectId: seeded.projectId,
        taskId: task.id,
        now: reapAt.toISOString(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await caller.e2e.runConversationRetention({
        projectId: seeded.projectId,
        taskId: task.id,
        now: now.toISOString(),
      }),
    ).toMatchObject({ claimed: false, reaped: false });
    expect(
      await caller.e2e.runConversationRetention({
        projectId: seeded.projectId,
        taskId: task.id,
        now: reapAt.toISOString(),
      }),
    ).toMatchObject({ claimed: true, reaped: true });
    const [after] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    const [untouched] = await db.select().from(tasks).where(eq(tasks.id, other.id));
    expect(after).toMatchObject({
      conversationRetentionClaimToken: null,
      conversationRetentionClaimUntil: null,
    });
    expect(untouched?.conversationRetentionDueAt).not.toBeNull();
    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, other.id), eq(events.eventType, "TaskCompleted"))),
    ).toHaveLength(0);
    expect(
      await caller.e2e.runConversationRetention({
        projectId: seeded.projectId,
        taskId: task.id,
        now: reapAt.toISOString(),
      }),
    ).toMatchObject({ reaped: false });
    expect(
      await caller.e2e.runConversationRetention({
        projectId: seeded.projectId,
        taskId: task.id,
        now: reapAt.toISOString(),
      }),
    ).toMatchObject({ claimed: false, reaped: false });
    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, task.id), eq(events.eventType, "TaskCompleted"))),
    ).toHaveLength(1);
  });

  it("accepts cleanup and document application effect kinds", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("extra-effects"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("task missing");
    expect(
      await caller.e2e.dispatchTaskEffects({
        projectId: seeded.projectId,
        taskId: task.id,
        kinds: ["worktree_cleanup", "task_data_purge", "result_document_apply"],
      }),
    ).toEqual([]);
  });

  it("seeds a taskless project for flows that create their own tasks", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("taskless-scenario"),
      tasks: [],
    });
    expect(seeded.tasks).toEqual([]);
    await expect(
      caller.workflow.get({ projectId: seeded.projectId, id: seeded.workflowId }),
    ).resolves.toMatchObject({ id: seeded.workflowId });
  });

  const assertQuotaPassNoReplacement = async (disabled: boolean) => {
    const seeded = await seedIdleDreamTask(db, { accountId, userId }, 0);
    const [agent] = await db.select().from(agents).where(eq(agents.id, seeded.coordinator.id));
    if (!agent) throw new Error("coordinator missing");
    const marker = new Date(Date.now() + 120_000);
    await db
      .update(agents)
      .set({
        state: "errored",
        lastErrorKind: "quota_exceeded",
        retryReason: "quota_exceeded",
        retryNotBefore: marker,
      })
      .where(eq(agents.id, agent.id));
    const owner = { projectId: seeded.projectId, taskId: seeded.taskId, agentId: agent.id };
    const aged = await caller.e2e.advanceAgentRetry({
      ...owner,
      seconds: disabled ? 121 : 1,
      expectedRetryNotBefore: marker,
      expectedExecutionGeneration: agent.executionGeneration,
    });
    const candidates = () =>
      readSchedulerRetryResumeCandidates(db, {
        after: null,
        now: new Date(),
        runtimeId: seeded.runtimeId,
      });
    if (disabled)
      expect((await candidates()).map((candidate) => candidate.agentId)).toContain(agent.id);
    else expect(await candidates()).toEqual([]);
    await db
      .update(projects)
      .set({ autoResumeOnQuota: !disabled })
      .where(eq(projects.id, seeded.projectId));
    const commandCount = vi.mocked(sendRuntimeCommand).mock.calls.length;
    const worker = startSchedulerWorker(db, {
      localSessions: () => [
        {
          runtimeId: seeded.runtimeId,
          connectionId: `test:${seeded.runtimeId}`,
          activeConnectionSeq: 1,
        },
      ],
      runPass: async () => {
        await runRuntimeRetryPass({
          db,
          runtimeId: seeded.runtimeId,
          now: () => new Date(),
          resumeRetryParked: resumeRetryParkedAgent,
          isRuntimeConnected: () => true,
        });
        return { nextDueAt: null };
      },
      pollMs: 60_000,
    });
    try {
      await worker.poll();
      await expect
        .poll(() => caller.e2e.agentRetryPassReceipt({ ...owner, passFence: aged.passFence }))
        .not.toBeNull();
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.slice(commandCount)
          .map((call) => call[1].type),
      ).toEqual([]);
      const [after] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(after?.pid).toBe(agent.pid);
      expect(after?.executionGeneration).toBe(agent.executionGeneration);
      expect(after?.shutdownRequestedAt).toBeNull();
      expect(after?.retryNotBefore).toEqual(aged.after);
    } finally {
      await worker.stop();
    }
  };

  it("returns a completed retry-pass receipt before a quota marker comes due", () =>
    assertQuotaPassNoReplacement(false));

  it("returns a completed retry-pass receipt while quota auto-resume is disabled", () =>
    assertQuotaPassNoReplacement(true));

  it("CAS-ages one exact retry marker, enforces membership and waits for a completed worker pass", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("retry-seam"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("task missing");
    const session = await seedSchedulerRuntime(db, "retry-seam-runtime", new Date());
    const marker = new Date(Date.now() + 120_000);
    const roleId = seeded.roleIds.Coordinator;
    if (!roleId) throw new Error("Coordinator role missing");
    const [agent] = await db
      .insert(agents)
      .values({
        taskId: task.id,
        roleId,
        state: "errored",
        lastErrorKind: "quota_exceeded",
        retryReason: "quota_exceeded",
        retryNotBefore: marker,
        runtimeId: session.runtimeId,
        executionGeneration: 5,
        pid: 1234,
        agentConfig: { type: "opencode", model: "scripted/coordinator" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
      })
      .returning();
    if (!agent) throw new Error("agent missing");
    const owner = { projectId: seeded.projectId, taskId: task.id, agentId: agent.id };
    const input = {
      ...owner,
      seconds: 121,
      expectedRetryNotBefore: marker,
      expectedExecutionGeneration: 5,
    };
    await expect(foreignCaller.e2e.advanceAgentRetry(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      caller.e2e.advanceAgentRetry({ ...input, expectedExecutionGeneration: 4 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const aged = await caller.e2e.advanceAgentRetry(input);
    expect(aged.before).toEqual(marker);
    expect(aged.after?.getTime()).toBe(marker.getTime() - 121_000);
    expect(aged.executionGeneration).toBe(5);
    await expect(caller.e2e.advanceAgentRetry(input)).rejects.toMatchObject({ code: "CONFLICT" });
    const demand = (
      await db
        .select()
        .from(schedulerWakeups)
        .where(eq(schedulerWakeups.runtimeId, session.runtimeId))
    )[0];
    expect(demand?.seq).toBe(aged.passFence.requestedSeq);
    expect(
      await caller.e2e.agentRetryPassReceipt({ ...owner, passFence: aged.passFence }),
    ).toBeNull();
    let release: () => void = () => {
      throw new Error("release is not initialized");
    };
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runPass = vi.fn(async () => {
      await held;
      return { nextDueAt: null };
    });
    const worker = startSchedulerWorker(db, {
      localSessions: () => [session],
      runPass,
      pollMs: 60_000,
    });
    try {
      await worker.poll();
      expect(runPass).toHaveBeenCalledTimes(1);
      expect(
        await caller.e2e.agentRetryPassReceipt({ ...owner, passFence: aged.passFence }),
      ).toBeNull();
      release();
      await expect
        .poll(() => caller.e2e.agentRetryPassReceipt({ ...owner, passFence: aged.passFence }))
        .not.toBeNull();
      // Completion is a read barrier even when the pass leaves the process untouched.
      const [unchanged] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(unchanged?.pid).toBe(1234);
      expect(unchanged?.executionGeneration).toBe(5);
      expect(unchanged?.retryNotBefore).toEqual(aged.after);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalledWith(
        session.runtimeId,
        expect.objectContaining({ type: "SpawnAgent" }),
        expect.anything(),
      );
    } finally {
      release();
      await worker.stop();
    }
    const nextFence = await caller.e2e.requestAgentRetryPass(owner);
    expect(await caller.e2e.agentRetryPassReceipt({ ...owner, passFence: nextFence })).toBeNull();
    await expect(
      foreignCaller.e2e.agentRetryPassReceipt({ ...owner, passFence: nextFence }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("ages one spawn timestamp and refuses a foreign task", async () => {
    const seeded = await caller.e2e.seedBehavioralScenario({
      accountId,
      ...baseScenario("age-scenario"),
    });
    const foreign = await foreignCaller.e2e.seedBehavioralScenario({
      accountId: foreignAccountId,
      ...baseScenario("age-foreign"),
    });
    const task = seeded.tasks[0];
    if (!task) throw new Error("seeded task missing");
    const coordinatorRoleId = seeded.roleIds.Coordinator;
    if (!coordinatorRoleId) throw new Error("seeded coordinator role missing");
    const before = new Date();
    const [agent] = await db
      .insert(agents)
      .values({
        taskId: task.id,
        roleId: coordinatorRoleId,
        state: "idle",
        agentConfig: { type: "opencode", model: "scripted/coordinator" },
        worktreePath: "",
        branchName: "",
        wireName: "coordinator",
        lastSpawnAt: before,
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error("agent insert failed");

    await expect(
      foreignCaller.e2e.ageAgentSpawn({
        projectId: foreign.projectId,
        taskId: task.id,
        agentId: agent.id,
        seconds: 91,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const aged = await caller.e2e.ageAgentSpawn({
      projectId: seeded.projectId,
      taskId: task.id,
      agentId: agent.id,
      seconds: 91,
    });
    expect(aged?.getTime()).toBe(before.getTime() - 91_000);
    const [row] = await db
      .select({ lastSpawnAt: agents.lastSpawnAt })
      .from(agents)
      .where(and(eq(agents.id, agent.id), eq(agents.taskId, task.id)));
    expect(row?.lastSpawnAt?.getTime()).toBe(before.getTime() - 91_000);
  });
});
