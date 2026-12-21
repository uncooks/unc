import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * Project row lock mode for non-deletion writers.
 *
 * Card counter and artifact serial writers fire an FK recheck on `projects`
 * (KEY SHARE) when they touch a counter row their transaction already wrote.
 * These writers hold the project FOR NO KEY UPDATE. It admits KEY SHARE and
 * conflicts with FOR SHARE, so each spec probes both while the writer is parked.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  agents,
  projectQuotaPolicyWork,
  projects,
  taskStates,
  tasks,
  validations,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { armDreamWakeInTransaction } from "@/server/engine/dream-wake";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import {
  memoryWriteSettingsDigest,
  resolveMemorySettings,
} from "@/server/engine/memory/embedding/settings";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { updateProjectPollGuardrailSettings } from "@/server/engine/project-guardrails";
import {
  mutateProjectQuotaPolicy,
  publishProjectQuotaPolicyPage,
} from "@/server/engine/project-quota-policy";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { prelockValidationCancellationOwners } from "@/server/engine/validation-rounds";
import { clearProjectCanvasDeletionFence } from "@/server/integrations/slack/canvas-mirror";
import { lockAndValidateMemoryWriteSettings } from "@/server/mcp/tools/memory";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { lockTaskCardMutation } from "@/server/task-state/card-publication";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { lockExecutingGoal } from "@/server/task-state/goal-execution";
import {
  assertLockedGoalStartWitness,
  resolveGoalStartWitness,
} from "@/server/task-state/goal-start-witness";
import {
  buildMcpSession,
  createValidatorTopology,
  fixtureExecution,
  makeWorkerValidator,
  scaffoldTask,
} from "../helpers/fixtures";
import { dreamAgent, restDreamAgents, seedIdleDreamTask } from "../helpers/idle-dream-wake";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { deadlockCount, installTriggerGate, nowaitProbe } from "../helpers/postgres-lock-probes";
import { seedProjectFixture } from "../helpers/postgres-task-state";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
    { runtimeHasCapability: vi.fn(() => true) },
  );
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

describePostgres("project row lock mode", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let writer: PostgresSession;
  let prober: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "project_lock_mode", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    writer = await env.session("project writer");
    prober = await env.session("lock prober");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function expectFkPassesAndReadersWait(projectId: string): Promise<void> {
    expect(
      await nowaitProbe(prober, `SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT`, [
        projectId,
      ]),
    ).toBe("acquired");
    expect(
      await nowaitProbe(prober, `SELECT 1 FROM projects WHERE id = $1 FOR SHARE NOWAIT`, [
        projectId,
      ]),
    ).toBe("locked");
  }

  /** Run `body` in a writer transaction, park it after `body`, probe, then commit. */
  async function parkedInTransaction(
    projectId: string,
    body: (tx: Parameters<Parameters<PostgresSession["db"]["transaction"]>[0]>[0]) => Promise<void>,
  ): Promise<void> {
    const parked = barrier();
    const release = barrier();
    const run = writer.db.transaction(async (tx) => {
      await body(tx);
      parked.release();
      await release.wait;
    });
    await parked.wait;
    try {
      await expectFkPassesAndReadersWait(projectId);
    } finally {
      release.release();
      await run;
    }
  }

  it("two normal-work project writers acquire their final mode before either updates", async () => {
    const { projectId } = await seedProjectFixture(seeder);
    const held = barrier(),
      release = barrier();
    const first = writer.db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, projectId, { projectRowLock: "no key update" });
      held.release();
      await release.wait;
      await tx
        .update(projects)
        .set({ description: "first writer" })
        .where(eq(projects.id, projectId));
    });
    const firstSettled = Promise.allSettled([first]);
    await held.wait;
    const second = prober.db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, projectId, { projectRowLock: "no key update" });
      await tx
        .update(projects)
        .set({ description: "second writer" })
        .where(eq(projects.id, projectId));
    });
    const secondSettled = Promise.allSettled([second]);
    try {
      expect(await env.waitUntilBlocked(prober, { operation: second })).toContain(writer.pid);
      release.release();
      await Promise.all([first, second]);
      const [row] = await env.readCommitted<{ description: string }>(
        "SELECT description FROM projects WHERE id = $1",
        [projectId],
      );
      expect(row?.description).toBe("second writer");
    } finally {
      release.release();
      await Promise.all([firstSettled, secondSettled]);
    }
  });

  it("memory write settings lock lets FK checks through", async () => {
    const { projectId } = await seedProjectFixture(seeder);
    await parkedInTransaction(projectId, async (tx) => {
      const [row] = await tx
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, projectId));
      const digest = memoryWriteSettingsDigest(resolveMemorySettings(row?.memorySettings));
      await lockAndValidateMemoryWriteSettings(tx, projectId, digest);
    });
  });

  it("poll guardrail settings update lets FK checks through", async () => {
    const { projectId } = await seedProjectFixture(seeder);
    await parkedInTransaction(projectId, async (tx) => {
      const result = await updateProjectPollGuardrailSettings(tx, {
        projectId,
        input: {
          mode: "nudge",
          audiences: ["coordinator"],
          windowMs: 60_000,
          nudgeThreshold: 6,
          interruptThreshold: 8,
          interruptDelayMs: 500,
        },
      });
      expect(result.changed).toBe(true);
    });
  });

  it("quota policy mutation lets FK checks through", async () => {
    const { projectId } = await seedProjectFixture(seeder);
    const parked = barrier();
    const release = barrier();
    const run = mutateProjectQuotaPolicy(writer.db, projectId, false, async (tx) => {
      await tx.update(projects).set({ autoResumeOnQuota: false }).where(eq(projects.id, projectId));
      parked.release();
      await release.wait;
    });
    await parked.wait;
    try {
      await expectFkPassesAndReadersWait(projectId);
    } finally {
      release.release();
      await run;
    }
  });

  it("quota policy page publication lets FK checks through", async () => {
    const { projectId } = await seedProjectFixture(seeder);
    await seeder.query(
      `INSERT INTO project_quota_policy_work (project_id, claim_token, claim_until, available_at)
       VALUES ($1, 'lock-mode-token', now() + interval '5 minutes', now())`,
      [projectId],
    );
    const [claimed] = await writer.db
      .select()
      .from(projectQuotaPolicyWork)
      .where(eq(projectQuotaPolicyWork.projectId, projectId));
    if (!claimed) throw new Error("quota policy work fixture missing");
    const gate = await installTriggerGate(
      seeder,
      "project_quota_policy_work",
      "UPDATE",
      `NEW.project_id = '${projectId}'`,
    );
    await gate.close();
    const run = publishProjectQuotaPolicyPage(writer.db, claimed);
    try {
      await env.waitUntilBlocked(writer);
      await expectFkPassesAndReadersWait(projectId);
    } finally {
      await gate.open();
      await run;
      await gate.drop();
    }
  });

  it("canvas deletion fence clear lets FK checks through", async () => {
    const { projectId } = await seedProjectFixture(seeder);
    await seeder.query(`UPDATE projects SET canvas_deletion_started_at = now() WHERE id = $1`, [
      projectId,
    ]);
    const gate = await installTriggerGate(
      seeder,
      "projects",
      "UPDATE",
      `NEW.id = '${projectId}' AND OLD.canvas_deletion_started_at IS NOT NULL AND NEW.canvas_deletion_started_at IS NULL`,
    );
    await gate.close();
    const run = clearProjectCanvasDeletionFence(writer.db, projectId);
    try {
      await env.waitUntilBlocked(writer);
      await expectFkPassesAndReadersWait(projectId);
    } finally {
      await gate.open();
      await run;
      await gate.drop();
    }
    const [row] = await env.readCommitted<{ started: Date | null }>(
      `SELECT canvas_deletion_started_at AS started FROM projects WHERE id = $1`,
      [projectId],
    );
    expect(row?.started).toBeNull();
  });
});

type WriterTx = Parameters<Parameters<PostgresSession["db"]["transaction"]>[0]>[0];

/**
 * Task row lock mode for goal-first lockers.
 *
 * A goal child that writes its own row twice in one transaction rechecks
 * `tasks_goal_task_id_fkey` and takes KEY SHARE on the goal. Every shared
 * goal-prefix helper holds the goal FOR NO KEY UPDATE, which admits that KEY
 * SHARE and still refuses FOR SHARE, so the child writer never waits on the
 * goal holder. The incident spec replays the 2026-10-19 cycle: a goal-first
 * locker waiting on the child while the child's dream-wake spawn commits.
 */
describePostgres("task row lock mode", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let holder: PostgresSession;
  let child: PostgresSession;
  let prober: PostgresSession;

  beforeAll(async () => {
    process.env.VITEST = "true";
    env = await createPostgresTestEnv({ label: "task_lock_mode", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    holder = await env.session("goal holder");
    child = await env.session("child writer");
    prober = await env.session("lock prober");
    setTestDb(seeder.db);
  }, 180_000);

  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });

  /** A goal in execute owning the idle dream task as its child. */
  async function goalFamily() {
    const s = await seedIdleDreamTask(seeder.db);
    const goal = await scaffoldTask(seeder.db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
      taskNumber: 2,
      taskSlug: "goal-2",
      withRuntime: { coordinatorRuntimeId: s.runtimeId },
    });
    await updateTaskPolicy(seeder.db, goal.taskId, { projectId: s.projectId, kind: "goal" });
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(seeder.db, s.taskId, { goalTaskId: goal.taskId });
    return { s, goal: { ...goal, projectId: s.projectId } };
  }

  async function completesUnblocked<T>(session: PostgresSession, work: Promise<T>): Promise<T> {
    try {
      while ((await settleState(work)) === "pending") await env.assertNotBlocked(session);
    } catch (error) {
      void work.catch(() => undefined);
      throw error;
    }
    return work;
  }

  /**
   * Hold the goal through `lock`, then probe it and run a child double write.
   * KEY SHARE gets the goal and FOR SHARE does not; the child's second write
   * rechecks its goal foreign key and completes.
   */
  async function expectGoalAdmitsChildWriters(
    goalId: string,
    childId: string,
    lock: (tx: WriterTx) => Promise<void>,
  ): Promise<void> {
    const parked = barrier();
    const release = barrier();
    const run = holder.db.transaction(async (tx) => {
      await lock(tx);
      parked.release();
      await release.wait;
    });
    await parked.wait;
    try {
      expect(
        await nowaitProbe(prober, `SELECT 1 FROM tasks WHERE id = $1 FOR KEY SHARE NOWAIT`, [
          goalId,
        ]),
      ).toBe("acquired");
      expect(
        await nowaitProbe(prober, `SELECT 1 FROM tasks WHERE id = $1 FOR SHARE NOWAIT`, [goalId]),
      ).toBe("locked");
      await completesUnblocked(
        child,
        child.db.transaction(async (tx) => {
          await tx.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, childId));
          await tx.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, childId));
        }),
      );
    } finally {
      release.release();
      await run;
    }
  }

  it("lockGoalChildParentRows holds the goal FOR NO KEY UPDATE", async () => {
    const { s, goal } = await goalFamily();
    await expectGoalAdmitsChildWriters(goal.taskId, s.taskId, async (tx) => {
      await lockGoalChildParentRows(tx, {
        goalTaskId: goal.taskId,
        goalieAgentId: goal.coordinator.id,
      });
    });
  });

  it("lockExecutingGoal holds the goal FOR NO KEY UPDATE", async () => {
    const { s, goal } = await goalFamily();
    await expectGoalAdmitsChildWriters(goal.taskId, s.taskId, async (tx) => {
      expect(await lockExecutingGoal(tx, goal.taskId, goal.projectId)).toBe(true);
    });
  });

  it("assertLockedGoalStartWitness holds the goal FOR NO KEY UPDATE", async () => {
    const { s, goal } = await goalFamily();
    const task = { goalTaskId: goal.taskId, projectId: goal.projectId };
    const witness = await resolveGoalStartWitness(seeder.db, task);
    await expectGoalAdmitsChildWriters(goal.taskId, s.taskId, async (tx) => {
      await assertLockedGoalStartWitness(tx, task, witness);
    });
  });

  it("the entity mutation boundary holds the goal FOR NO KEY UPDATE", async () => {
    const { s, goal } = await goalFamily();
    const boundary = productionTaskEntityMutationBoundary(holder.db);
    await expectGoalAdmitsChildWriters(goal.taskId, s.taskId, async (tx) => {
      await boundary.mutateBatchInTransaction(tx, [goal.taskId], () =>
        Promise.resolve({ value: null, targets: [] }),
      );
    });
  });

  it("lockTaskCardMutation holds the goal FOR NO KEY UPDATE", async () => {
    const { s, goal } = await goalFamily();
    await expectGoalAdmitsChildWriters(goal.taskId, s.taskId, async (tx) => {
      await lockTaskCardMutation(tx, {
        projectId: goal.projectId,
        taskId: goal.taskId,
        writerKind: "agent",
      });
    });
  });

  it("prelockValidationCancellationOwners holds the goal prefix FOR NO KEY UPDATE", async () => {
    const goal = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "goal-1",
      taskStatus: "running",
      coordinatorState: "working",
    });
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, goal.taskId));
    await updateTaskPolicy(seeder.db, goal.taskId, { kind: "goal" });
    await createValidatorTopology(seeder.db, goal, { freezeExecution: true, count: 1 });
    const planChild = await scaffoldTask(seeder.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: 2,
      taskSlug: "plan-child",
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "idle",
      workerState: "idle",
    });
    await updateTaskPolicy(seeder.db, planChild.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      validationEffort: "light",
    });
    await seeder.db
      .update(agents)
      .set(await fixtureExecution(seeder.db, planChild.taskId))
      .where(eq(agents.taskId, planChild.taskId));
    await makeWorkerValidator(seeder.db, planChild.workerRoleId);
    const submitted = await mcpSubmitPlan(
      seeder.db,
      buildMcpSession({ ...planChild, projectId: goal.projectId }, "coordinator", {
        taskKind: "regular",
        requirePlanApproval: true,
        validationEffort: "light",
      }),
      "Implement the core dependency",
      { commandId: "lock-mode-plan" },
    );
    await runEffectSweep(seeder.db, { kinds: ["automatic_validation_kick"] });
    const [pass] = await seeder.db
      .select()
      .from(validations)
      .where(and(eq(validations.taskId, planChild.taskId), eq(validations.status, "running")));
    if (!pass?.roundId) throw new Error("automatic Plan pass missing");
    const roundId = pass.roundId;
    // The prelock holds its target child too, so a sibling child does the double write.
    const sibling = await scaffoldTask(seeder.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 3,
      taskSlug: "sibling-child",
    });
    await updateTaskPolicy(seeder.db, sibling.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
    });
    await expectGoalAdmitsChildWriters(goal.taskId, sibling.taskId, async (tx) => {
      const prelock = await prelockValidationCancellationOwners(tx, {
        roundId,
        target: { kind: "plan", taskId: planChild.taskId, planId: submitted.planId },
        policy: "plan_decision_exact_round",
        reason: "lock mode probe",
      });
      expect(prelock).toBeDefined();
    });
  });

  it("a goal-first locker and a child dream-wake spawn both commit without a deadlock", async () => {
    const { s, goal } = await goalFamily();
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(seeder.db, [s.worker.id]);
    const queuedAt = new Date();
    await seeder.db
      .update(agents)
      .set({ dreamingQueuedAt: queuedAt })
      .where(eq(agents.id, s.worker.id));
    const worker = await dreamAgent(seeder.db, s.worker.id);
    const repairId = await armDreamWakeInTransaction(seeder.db, s.taskId, {
      agentId: worker.id,
      executionGeneration: worker.executionGeneration,
      witness: queuedAt.toISOString(),
      mode: "worker_shutdown",
    });
    // With both deadlines NULL, the lifecycle arm really writes the child row.
    await seeder.db
      .update(tasks)
      .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
      .where(eq(tasks.id, s.taskId));
    const deadlocksBefore = await deadlockCount(env, [holder, child]);
    const gate = await installTriggerGate(
      prober,
      "tasks",
      "UPDATE",
      `NEW.id = '${s.taskId}'`,
      "AFTER",
    );
    try {
      await gate.close();
      const goalHeld = barrier();
      const wake = runEffectSweep(child.db, { kinds: ["db_repair"], effectIds: [repairId] });
      await env.waitUntilBlocked(child);
      const locker = holder.db.transaction(async (tx) => {
        await lockGoalChildParentRows(tx, {
          goalTaskId: goal.taskId,
          goalieAgentId: goal.coordinator.id,
        });
        goalHeld.release();
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, s.taskId))
          .for(TASK_ROW_LOCK);
      });
      await goalHeld.wait;
      await env.waitUntilBlockedBy([holder], child);
      await gate.open();
      await Promise.all([wake, locker]);
    } finally {
      await gate.open().catch(() => undefined);
      await gate.drop();
    }
    expect(await deadlockCount(env, [holder, child])).toBe(deadlocksBefore);
    const wakes = await env.readCommitted<{ state: string }>(
      "SELECT state FROM task_effects WHERE task_id=$1 AND agent_id=$2 AND effect_kind='runtime_wake'",
      [s.taskId, String(worker.id)],
    );
    expect(wakes).toHaveLength(1);
  });
});
