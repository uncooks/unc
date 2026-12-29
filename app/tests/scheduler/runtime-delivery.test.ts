import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  accounts,
  agents,
  members,
  pendingAgentInputs,
  plans,
  projects,
  projectSerials,
  roles,
  runtimes,
  schedulerWakeups,
  taskEffects,
  tasks,
  taskStates,
  todos,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import {
  dispatchPendingInputsForAgent,
  drainPendingInputsForRuntime,
} from "@/server/engine/delivery";
import {
  defaultDormancyDeps,
  findDormancyCandidates,
  runDormancySweep,
} from "@/server/engine/dormancy";
import { reserveDreamInput } from "@/server/engine/dream-input";
import { EmittedSystemInputs, insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import {
  sweepLostPendingInputDeliveries,
  sweepOwnerlessPendingInputs,
} from "@/server/engine/pending-input-outbox";
import {
  approvePlanAndRelease,
  recordPlanApproval,
  releaseApprovedPlan,
} from "@/server/engine/plan";
import {
  sweepStrandedAgents,
  sweepStrandedValidatorRecycleArmings,
} from "@/server/engine/stranded-agents";
import {
  SYSTEM_INPUT_LOOP_THRESHOLD,
  tryIncrementAndMaybeError,
} from "@/server/engine/system-input-counter";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { planGateError } from "@/server/mcp/plan-gate";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

const authorities = new Map<string, ReturnType<typeof sessionAuthority>>();
vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation((id: string) => authorities.get(id) ?? null),
    isRuntimeConnected: vi.spyOn(actual, "isRuntimeConnected").mockReturnValue(true),
  };
});
vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  checkedSpyOn(actual, "sendRuntimeCommand");
  return actual;
});
vi.mock("@/server/engine/review", () => ({ handleTaskQuiescence: vi.fn(() => Promise.resolve()) }));
beforeEach(() => {
  authorities.clear();
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

async function openTodo(db: TestDb, fixture: Awaited<ReturnType<typeof seed>>) {
  const id = ulid();
  await db.insert(todos).values({
    id,
    taskId: fixture.taskId,
    seq: 1,
    content: "track the delivery ledger",
    kind: "todo",
    targetType: "agent",
    targetAgentId: fixture.agent.id,
    createdByAgentId: fixture.agent.id,
  });
  return id;
}

async function seed(db: TestDb) {
  const accountId = ulid();
  const userId = ulid();
  const runtimeId = ulid();
  const projectId = ulid();
  const roleId = ulid();
  const workflowId = ulid();
  const taskId = ulid();
  await db
    .insert(accounts)
    .values({ id: accountId, slug: `dispatch-${accountId}`, createdAt: new Date() });
  await db.insert(users).values({ id: userId, name: "U", email: `${userId}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId: accountId,
    name: "runtime",
    apiKeyHash: "hash",
    status: "connected",
    activeConnectionId: "connection-1",
    activeConnectionSeq: 1,
    connectionLeaseAt: new Date(),
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
  });
  await seedRuntimeAuthorityGates(db);
  await db.insert(projects).values({
    id: projectId,
    slug: `project-${projectId.toLowerCase()}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId, projectId },
    {
      repoUrl: "https://github.com/o/runtime-delivery",
      forgeRepoId: "7",
    },
  );
  await provisionTestAccountKeys(db, accountId);
  await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "token" });
  await db.insert(roles).values({
    id: roleId,
    projectId,
    name: "Worker",
    description: "Worker",
    systemPrompt: "work",
    agent: { type: "claude", model: "opus" },
  });
  await db.insert(workflows).values({
    id: workflowId,
    projectId,
    name: "Workflow",
    coordinatorRoleId: roleId,
  });
  await db.insert(workflowRoles).values({ workflowId, roleId });
  await createTaskWithLifecycle(db, {
    commandId: `baseline:${taskId}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: projectId },
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId,
      number: 1,
      workflowId,
      slug: "dispatch-task",
      title: "Dispatch",
      content: "Dispatch",
      deliveryCode: "not_required",
      resultRequirement: "optional",
      createdBy: userId,
    }),
  });
  const incarnation = "00000000-0000-4000-8000-000000000111";
  const [agent] = await db
    .insert(agents)
    .values({
      taskId,
      runtimeId,
      roleId,
      state: "working",
      pid: 42,
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/worktree",
      branchName: "branch",
      wireName: "worker",
      instanceIndex: 1,
      turnIncarnationId: incarnation,
    })
    .returning();
  if (!agent) throw new Error("agent insert failed");
  authorities.set(runtimeId, sessionAuthority(runtimeId, "connection-1", 1));
  return { taskId, runtimeId, projectId, workflowId, userId, agent, incarnation };
}

async function reserve(
  db: TestDb,
  fixture: Awaited<ReturnType<typeof seed>>,
  kind:
    | "review_notice"
    | "incomplete_todos_nudge"
    | "worker_work_unintegrated_nudge" = "review_notice",
  nudgeGuard = false,
) {
  return db.transaction((tx) =>
    insertPendingAgentInput(
      tx,
      {
        kind,
        id: ulid(),
        taskId: fixture.taskId,
        targetAgentId: fixture.agent.id,
        payload: "durable input",
        ...(nudgeGuard ? { dispatchGuard: { kind: "nudge", nudgeKind: kind } } : {}),
      },
      { emit: { kind } },
    ),
  );
}

describe("runtime-scoped delivery", () => {
  it("commits the target wakeup with reservation and rolls both back together", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seed(db);
      await expect(
        db.transaction(async (tx) => {
          await insertPendingAgentInput(
            tx,
            {
              kind: "review_notice",
              id: ulid(),
              taskId: fixture.taskId,
              targetAgentId: fixture.agent.id,
              payload: "rollback",
            },
            { emit: { kind: "review_notice" } },
          );
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      expect(await db.select().from(schedulerWakeups)).toHaveLength(0);
      await reserve(db, fixture);
      expect(await db.select().from(schedulerWakeups)).toMatchObject([
        { runtimeId: fixture.runtimeId, seq: 1 },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["ownerless", "drain"] as const)(
    "%s leaves another runtime's inputs unclaimed",
    async (method) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const source = await seed(db),
          other = await seed(db);
        await reserve(db, source);
        const reserved = await reserve(db, other);
        const result =
          method === "ownerless"
            ? await sweepOwnerlessPendingInputs(db, { runtimeId: source.runtimeId })
            : await drainPendingInputsForRuntime(db, source.runtimeId);
        expect(result.more).toBe(false);
        const [untouched] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, reserved.row?.id ?? "missing"));
        expect(untouched?.dispatchClaimedAt).toBeNull();
        expect(
          vi.mocked(sendRuntimeCommand).mock.calls.every(([id]) => id === source.runtimeId),
        ).toBe(true);
        expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("lost-claim expiry leaves another runtime's aged claim intact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await seed(db),
        other = await seed(db),
        now = new Date();
      for (const fixture of [source, other]) {
        await db
          .update(agents)
          .set({
            runtimeObservedState: "idle",
            runtimeObservedAt: new Date(now.getTime() - 600_000),
            runtimeObservedSpawnIncarnationId: fixture.incarnation,
          })
          .where(eq(agents.id, fixture.agent.id));
        const row = await reserve(db, fixture);
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(now.getTime() - 86_400_001),
            deliveryAttemptId: ulid(),
            sentSpawnIncarnationId: fixture.incarnation,
          })
          .where(eq(pendingAgentInputs.id, row.row?.id ?? "missing"));
      }
      expect(
        await sweepLostPendingInputDeliveries(db, { runtimeId: source.runtimeId, now }),
      ).toEqual({ more: false, nextDueAt: null });
      expect(await db.select().from(pendingAgentInputs)).toMatchObject([
        { targetAgentId: other.agent.id },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a recipient repinned after enumeration without sending on its new runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await seed(db),
        later = await seed(db),
        destination = await seed(db);
      await db
        .update(agents)
        .set({ runtimeId: source.runtimeId })
        .where(eq(agents.id, later.agent.id));
      await reserve(db, source);
      await reserve(db, later);
      await drainPendingInputsForRuntime(db, source.runtimeId, {
        onCommandBuilt: async (row) => {
          if (row.targetAgentId !== source.agent.id) return;
          await db
            .update(agents)
            .set({ runtimeId: destination.runtimeId })
            .where(eq(agents.id, later.agent.id));
        },
      });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[0]).toBe(source.runtimeId);
      expect(
        (
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, later.agent.id))
        )[0]?.dispatchClaimedAt,
      ).toBeNull();
      vi.mocked(sendRuntimeCommand).mockClear();
      await drainPendingInputsForRuntime(db, destination.runtimeId);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[0]).toBe(destination.runtimeId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stranded repair scopes stop markers and reports the next grace deadline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await seed(db),
        other = await seed(db),
        now = new Date();
      for (const fixture of [source, other])
        await db
          .update(agents)
          .set({
            pid: null,
            intentionalStopAt: new Date(now.getTime() - 300_001),
            stopReason: "stranded",
          })
          .where(eq(agents.id, fixture.agent.id));
      const result = await sweepStrandedAgents(db, { runtimeId: source.runtimeId, now });
      expect(result.retiredAgentIds).toEqual([source.agent.id]);
      expect((await db.select().from(agents).where(eq(agents.id, other.agent.id)))[0]?.state).toBe(
        "working",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("recycle arming repair reserves only this runtime's stop", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await seed(db),
        other = await seed(db);
      for (const fixture of [source, other])
        await db
          .update(agents)
          .set({ validatorRecycleToken: `validator:${String(fixture.agent.id)}:recycle:0` })
          .where(eq(agents.id, fixture.agent.id));
      const result = await sweepStrandedValidatorRecycleArmings(db, {
        runtimeId: source.runtimeId,
      });
      expect(result.rearmedAgentIds).toEqual([source.agent.id]);
      expect(await db.select().from(taskEffects)).toMatchObject([
        { runtimeId: source.runtimeId, effectKind: "runtime_stop" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dormancy discovery filters by coordinator runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const source = await seed(db),
        other = await seed(db),
        now = new Date();
      for (const fixture of [source, other]) {
        await installLegacyTaskStatusPreset(db, fixture.taskId, "running");
        await db
          .update(agents)
          .set({ wireName: "coordinator" })
          .where(eq(agents.id, fixture.agent.id));
        await db
          .update(tasks)
          .set({ updatedAt: new Date(now.getTime() - defaultDormancyDeps.ttlMs - 1) })
          .where(eq(tasks.id, fixture.taskId));
      }
      expect(
        await findDormancyCandidates(
          db,
          { ...defaultDormancyDeps, now: () => now },
          { runtimeId: source.runtimeId },
        ),
      ).toEqual([source.taskId]);
      await runDormancySweep(
        db,
        { ...defaultDormancyDeps, now: () => now },
        { runtimeId: source.runtimeId },
      );
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, other.taskId)))[0]?.dormancyStartedAt,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops an execution nudge after replanning and keeps todo reminder delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    const warn = vi.spyOn(console, "warn");
    try {
      const fixture = await seed(db);
      await reserve(db, fixture, "worker_work_unintegrated_nudge");
      await installLegacyTaskStatusPreset(db, fixture.taskId, "planning");
      expect(await dispatchPendingInputsForAgent(db, fixture.agent.id)).toBe("empty");
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await openTodo(db, fixture);
      await reserve(db, fixture, "incomplete_todos_nudge", true);
      expect(await dispatchPendingInputsForAgent(db, fixture.agent.id)).toBe("sent");
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("drops a queued todo reminder once its recipient has no open todo", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seed(db);
      const todoId = await openTodo(db, fixture);
      await reserve(db, fixture, "incomplete_todos_nudge", true);
      // Replanning cancels the tracking todo behind the queued reminder.
      await db.update(todos).set({ completed: true }).where(eq(todos.id, todoId));
      await installLegacyTaskStatusPreset(db, fixture.taskId, "planning");
      expect(await dispatchPendingInputsForAgent(db, fixture.agent.id)).toBe("empty");
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["timeout", "replacement"] as const)(
    "drops a dream after %s between reservation and drain",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seed(db);
        const [dreamer] = await db
          .update(agents)
          .set({ dreamingRequestedAt: new Date(), state: "dreaming" })
          .where(eq(agents.id, fixture.agent.id))
          .returning();
        if (!dreamer) throw new Error("missing dreamer");
        await db.transaction((tx) =>
          reserveDreamInput(tx, dreamer, "dream", new EmittedSystemInputs()),
        );
        await db
          .update(agents)
          .set(
            reason === "timeout"
              ? { dreamingRequestedAt: null, state: "idle" }
              : { executionGeneration: 1, dreamingRequestedAt: null, state: "idle" },
          )
          .where(eq(agents.id, dreamer.id));
        await dispatchPendingInputsForAgent(db, dreamer.id);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("drains the dream kind during dreaming and queues ordinary inputs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seed(db);
      await reserve(db, fixture);
      const [dreamer] = await db
        .update(agents)
        .set({ dreamingRequestedAt: new Date(), state: "dreaming" })
        .where(eq(agents.id, fixture.agent.id))
        .returning();
      if (!dreamer) throw new Error("missing dreamer");
      await db.transaction((tx) =>
        reserveDreamInput(tx, dreamer, "dream", new EmittedSystemInputs()),
      );
      expect(await dispatchPendingInputsForAgent(db, dreamer.id)).toBe("sent");
      const rows = await db.select().from(pendingAgentInputs);
      expect(rows.find((row) => row.kind === "memory_review")?.dispatchClaimedAt).not.toBeNull();
      expect(rows.find((row) => row.kind === "review_notice")?.dispatchClaimedAt).toBeNull();
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reserves a remote nudge-loop stop with the errored transition", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seed(db);
      await installLegacyTaskStatusPreset(db, fixture.taskId, "running");
      await seedAgentLifecycleProjection(db, fixture.agent.id);
      await db
        .update(agents)
        .set({ systemInputCount: SYSTEM_INPUT_LOOP_THRESHOLD - 1 })
        .where(eq(agents.id, fixture.agent.id));
      authorities.clear();
      expect(
        await tryIncrementAndMaybeError(db, {
          taskId: fixture.taskId,
          agentId: fixture.agent.id,
          kind: "incomplete_todos_nudge",
          expectedExecutionGeneration: 0,
        }),
      ).toEqual({ allowed: true, errored: true });
      expect(await db.select().from(taskEffects)).toMatchObject([
        { effectKind: "runtime_stop", runtimeId: fixture.runtimeId },
      ]);
      expect(await db.select().from(schedulerWakeups)).toMatchObject([
        { runtimeId: fixture.runtimeId },
      ]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function approveFixture(db: TestDb) {
  const fixture = await seed(db);
  await db.insert(projectSerials).values({ projectId: fixture.projectId, kind: "task", value: 1 });
  await db.update(agents).set({ wireName: "coordinator" }).where(eq(agents.id, fixture.agent.id));
  await installLegacyTaskStatusPreset(db, fixture.taskId, "planning");
  const planId = ulid();
  await installExactCurrentPlanSnapshot(db, { taskId: fixture.taskId, planId, content: "plan" });
  await recordPlanApproval(db, { taskId: fixture.taskId, planId, userId: fixture.userId });
  return { ...fixture, planId };
}

async function reservePreReleaseApproval(
  db: TestDb,
  fixture: Awaited<ReturnType<typeof approveFixture>>,
) {
  // This models a pre-release approval row left by older code.
  await db.transaction((tx) =>
    insertPendingAgentInput(
      tx,
      {
        id: `plan-approval:${fixture.planId}`,
        notificationId: `plan-approval:${fixture.planId}`,
        taskId: fixture.taskId,
        targetAgentId: fixture.agent.id,
        kind: "plan_verdict",
        refId: fixture.planId,
        payload: "Plan approved by user.",
      },
      { emit: { kind: "plan_verdict" } },
    ),
  );
}

it("withholds Plan approval until release commits, then admits create_task", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const fixture = await approveFixture(db);
    const policy = async () => {
      const [row] = await db
        .select({
          phase: taskStates.phase,
          planGate: taskStates.planGate,
          requirePlanApproval: tasks.requirePlanApproval,
          validationEffort: tasks.validationEffort,
        })
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(eq(tasks.id, fixture.taskId));
      if (!row) throw new Error("missing task policy");
      return row;
    };
    expect(await policy()).toMatchObject({ phase: "plan", planGate: "approved_release_pending" });
    expect(planGateError("create_task", await policy())).toContain("planning");
    vi.mocked(sendRuntimeCommand).mockClear();
    await dispatchPendingInputsForAgent(db, fixture.agent.id);
    expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(0);
    const held = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `plan-approval:${fixture.planId}`));
    expect(held).toEqual([]);
    await deferredPostCommitWork.run([], () => releaseApprovedPlan(db, { taskId: fixture.taskId }));
    await dispatchPendingInputsForAgent(db, fixture.agent.id);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => command)
        .filter(
          (command) => command.type === "SendInput" && command.text === "Plan approved by user.",
        ),
    ).toHaveLength(1);
    expect(planGateError("create_task", await policy())).toBeNull();
    const token = await signMcpJwt(
      {
        sub: "coordinator",
        task: formatTaskSessionClaimForTest(1),
        projectId: fixture.projectId,
        role: "coordinator",
        executionGeneration: 0,
      },
      getMcpJwtSecret(),
    );
    const response = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2024-11-05",
          "x-unc-mcp-call-id": crypto.randomUUID(),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_task",
            arguments: { slug: "after-release", title: "After release", content: "Work" },
          },
        }),
      }),
    );
    const body = (await response.json()) as {
      result?: { content?: { text: string }[] };
      error?: { message: string };
    };
    expect(body.error).toBeUndefined();
    expect(body.result?.content?.[0]?.text).not.toContain('"error"');
    const children = await db
      .select({ slug: tasks.slug })
      .from(tasks)
      .where(eq(tasks.relatedTaskId, fixture.taskId));
    expect(children).toEqual([{ slug: "after-release" }]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each(["cycle", "plan"] as const)("drops approval for a superseded %s", async (superseded) => {
  const { db, pglite } = await createTestDatabase();
  try {
    const fixture = await approveFixture(db);
    await reservePreReleaseApproval(db, fixture);
    if (superseded === "cycle") {
      await db.update(taskStates).set({ cycle: 2 }).where(eq(taskStates.taskId, fixture.taskId));
    } else {
      await db.update(plans).set({ isCurrent: false }).where(eq(plans.id, fixture.planId));
      await installExactCurrentPlanSnapshot(db, {
        taskId: fixture.taskId,
        planId: ulid(),
        content: "replacement plan",
      });
    }
    vi.mocked(sendRuntimeCommand).mockClear();
    await dispatchPendingInputsForAgent(db, fixture.agent.id);
    expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(0);
    expect(
      await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `plan-approval:${fixture.planId}`)),
    ).toEqual([]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("held approval lets unrelated input drain", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const fixture = await approveFixture(db);
    await reservePreReleaseApproval(db, fixture);
    await reserve(db, fixture);
    vi.mocked(sendRuntimeCommand).mockClear();
    expect(await dispatchPendingInputsForAgent(db, fixture.agent.id)).toBe("sent");
    expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toEqual([
      expect.objectContaining({ type: "SendInput", text: "durable input" }),
    ]);
    const [held] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `plan-approval:${fixture.planId}`));
    expect(held).toMatchObject({ dispatchClaimedAt: null, deliveryAttemptId: null });
    await deferredPostCommitWork.run([], () => releaseApprovedPlan(db, { taskId: fixture.taskId }));
    await dispatchPendingInputsForAgent(db, fixture.agent.id);
    await deferredPostCommitWork.run([], () => releaseApprovedPlan(db, { taskId: fixture.taskId }));
    await dispatchPendingInputsForAgent(db, fixture.agent.id);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => command)
        .filter(
          (command) => command.type === "SendInput" && command.text === "Plan approved by user.",
        ),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `plan-approval:${fixture.planId}`)),
    ).toMatchObject([{ id: held?.id, dispatchClaimedAt: expect.any(Date) as Date }]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each(["before_claim", "after_claim"] as const)(
  "fences superseded approval at %s",
  async (boundary) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await approveFixture(db);
      await deferredPostCommitWork.run([], () =>
        releaseApprovedPlan(db, { taskId: fixture.taskId }),
      );
      const sent = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, sent);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          accepted: true,
        };
      });
      const supersede = async () => {
        await db.update(taskStates).set({ cycle: 2 }).where(eq(taskStates.taskId, fixture.taskId));
      };
      await dispatchPendingInputsForAgent(db, fixture.agent.id, {
        ...(boundary === "before_claim"
          ? { onCommandBuilt: supersede }
          : { onClaimCommitted: supersede }),
      });
      await dispatchPendingInputsForAgent(db, fixture.agent.id);
      expect(sent).not.toHaveBeenCalled();
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `plan-approval:${fixture.planId}`)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("ordinary approval releases directly and delivers its verdict exactly once across replay", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const fixture = await seed(db);
    await db.update(agents).set({ wireName: "coordinator" }).where(eq(agents.id, fixture.agent.id));
    await installLegacyTaskStatusPreset(db, fixture.taskId, "planning");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(db, { taskId: fixture.taskId, planId, content: "plan" });
    vi.mocked(sendRuntimeCommand).mockClear();
    await deferredPostCommitWork.run([], () =>
      approvePlanAndRelease(db, {
        taskId: fixture.taskId,
        planId,
        userId: fixture.userId,
      }),
    );
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId)))[0],
    ).toMatchObject({ phase: "execute", planGate: "none" });
    await dispatchPendingInputsForAgent(db, fixture.agent.id);
    await deferredPostCommitWork.run([], () => releaseApprovedPlan(db, { taskId: fixture.taskId }));
    await dispatchPendingInputsForAgent(db, fixture.agent.id);
    const commands = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .filter(
        (command) => command.type === "SendInput" && command.text === "Plan approved by user.",
      );
    expect(commands).toHaveLength(1);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `plan-approval:${planId}`)),
    ).toMatchObject([{ dispatchClaimedAt: expect.any(Date) as Date }]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
