import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import {
  accounts,
  agents,
  events,
  plans,
  projects,
  roles,
  runtimes,
  taskStates,
  tasks,
  todos,
  users,
  workflowRoles,
  workflows,
  type AgentState,
} from "@/server/db/schema";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import {
  readSchedulerLongIdleWorkersCandidates,
  readSchedulerRetryResumeCandidates,
  readSchedulerStaleBlockersCandidates,
  runRuntimeRetryPass,
  runRuntimeSlotReleasePass,
  type SchedulerRuntimeDeps,
} from "@/server/scheduler/tick";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { updateTaskPolicy } from "../helpers/fixtures";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";

/** Minimal account/project/workflow scaffolding + a queue bound to a fresh runtime. No agents. */
async function setupProjectAndRuntime(db: TestDb): Promise<{
  accountId: string;
  projectId: string;

  runtimeId: string;
  workflowId: string;
  userId: string;
  coordRoleId: string;
}> {
  const accountId = ulid();
  // NB: a ULID's first 10 chars are pure millisecond timestamp (no
  // randomness at all) — `.slice(0, 8)` truncates entirely inside that
  // timestamp-only prefix, so calls made within the same millisecond (as
  // happens routinely once several sub-cases share one `it()`/DB) collide on
  // `accounts.slug` / `users.email`'s unique constraints. Use the full ulid
  // (its trailing 16 chars are randomness) so it's always unique regardless
  // of call timing.
  await db
    .insert(accounts)
    .values({ id: accountId, slug: `acct-${accountId}`, createdAt: new Date() });
  const userId = ulid();
  await db.insert(users).values({ id: userId, name: "tester", email: `u-${userId}@test.local` });

  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `p-${projectId}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId, projectId },
    {
      repoUrl: "https://github.com/o/r",
      forgeRepoId: "7",
    },
  );
  await provisionTestAccountKeys(db, accountId);
  await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "tok" });

  const coordRoleId = ulid();
  await db.insert(roles).values({
    id: coordRoleId,
    projectId,
    name: "Coordinator",
    description: "c",
    systemPrompt: "c",
    agent: { type: "claude", model: "sonnet" },
  });
  const workflowId = ulid();
  await db
    .insert(workflows)
    .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
  await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });

  const runtimeId = ulid();
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId: accountId,
    name: "rt",
    maxAgents: 1,
    apiKeyHash: "hash",
    status: "connected",
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] }],
  });
  await seedRuntimeAuthorityGates(db);

  return { accountId, projectId, runtimeId, workflowId, userId, coordRoleId };
}

let taskCounter = 0;

/** Seed legacy queue membership independently of maintenance lifecycle state. */
async function insertQueuedTask(
  db: TestDb,
  opts: {
    projectId: string;
    workflowId: string;
    userId: string;

    runtimeId?: string;

    status: LegacyTaskStatus;
    /** When set, inserts a plan row; approved also installs the exact release-pending state owner. */
    planApprovalStatus?: "pending" | "approved" | "rejected";
  },
): Promise<string> {
  taskCounter += 1;
  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId: opts.projectId,
      number: taskCounter,
      workflowId: opts.workflowId,
      slug: `task-${String(taskCounter)}`,
      title: "t",
      content: "t",
      createdBy: opts.userId,
      runtimeId: opts.runtimeId,

      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:scheduler:create:${taskId}`,
    ingress: "scheduler",
    receipt: { scope: "task", scopeId: taskId },
  });
  let planId: string | null = null;
  if (opts.planApprovalStatus) {
    planId = ulid();
    await ensureTaskPlanCycleClaimTx(db, taskId, 1);
    await db.insert(plans).values({
      id: planId,
      taskId,
      content: "plan",
      approvalStatus: opts.planApprovalStatus,
      revision: 1,
      cycle: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  const [state] = await db
    .select({ head: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId));
  if (!state?.head) throw new Error("queued task lifecycle baseline missing");
  let head = state.head;
  const append = async (
    key: string,
    payload: Parameters<typeof appendAndProjectTaskLifecycle>[1]["payload"],
  ) => {
    const result = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        dedupeKey: `test:scheduler:${taskId}:${key}`,
        previousLifecycleEventId: head,
        source: "system",
        payload,
      }),
    );
    if (!result.applied) throw new Error(`queued task fixture event ${payload.type} is obsolete`);
    head = result.event.id;
  };
  if (opts.status === "planning") {
    await append("planning", { type: "TaskPlanningStarted", cycle: 1 });
    if (planId) {
      await append("plan-submitted", { type: "PlanSubmitted", cycle: 1, planId });
      if (opts.planApprovalStatus === "approved") {
        await append("plan-approved", { type: "PlanApproved", cycle: 1, planId });
      } else if (opts.planApprovalStatus === "rejected") {
        await append("plan-rejected", { type: "PlanRejected", cycle: 1, planId });
      }
    }
  } else if (opts.status !== "created") {
    await append("execution", { type: "TaskExecutionStarted", cycle: 1, planId: null });
    if (opts.status === "review") {
      await append("assessment", { type: "TaskAssessmentStarted", cycle: 1, resultId: null });
    } else if (opts.status === "completed") {
      await append("completed", { type: "TaskCompleted", cycle: 1, cause: "user" });
    } else if (opts.status === "cancelled") {
      await append("cancelled", { type: "TaskCancelled", cycle: 1, cause: "user" });
    } else if (opts.status === "failed") {
      await append("failed", { type: "TaskFailed", cycle: 1, cause: "other" });
    }
  }
  return taskId;
}

/** Insert a live task without legacy queue membership. */
async function insertManualTask(
  db: TestDb,
  opts: { projectId: string; workflowId: string; userId: string; kind?: "regular" | "goal" },
): Promise<string> {
  taskCounter += 1;
  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId: opts.projectId,
      number: taskCounter,
      workflowId: opts.workflowId,
      slug: `task-${String(taskCounter)}`,
      title: "t",
      content: "t",
      createdBy: opts.userId,
      kind: opts.kind ?? "regular",

      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:scheduler:manual:create:${taskId}`,
    ingress: "scheduler",
    receipt: { scope: "task", scopeId: taskId },
  });
  const [state] = await db
    .select({ head: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId));
  if (!state?.head) throw new Error("manual task lifecycle baseline missing");
  await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId,
      dedupeKey: `test:manual-task-execution:${taskId}`,
      previousLifecycleEventId: state.head,
      source: "system",
      payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
    }),
  );
  return taskId;
}

/** Insert an `agents` row directly — no spawn helper creates agents in this codebase, so tests drive the runtime's live-agent/quota state straight through the DB. */
async function insertAgent(
  db: TestDb,
  opts: {
    taskId: string;
    runtimeId: string;
    roleId: string;
    state: AgentState;
    retryNotBefore?: Date | null;
    /** Coordinator identity is the wire name, not the role (see `getCoordinatorAgentForTask`). */
    wireName?: string;
  },
): Promise<number> {
  const [row] = await db
    .insert(agents)
    .values({
      taskId: opts.taskId,
      runtimeId: opts.runtimeId,
      roleId: opts.roleId,
      state: opts.state,
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/w",
      branchName: "b",
      wireName: opts.wireName ?? "coord",
      retryNotBefore: opts.retryNotBefore ?? null,
    })
    .returning({ id: agents.id });
  if (!row) throw new Error("agent insert returned no row");
  return row.id;
}

/**
 * Recorder for provider-retry calls. Deliberately NOT `vi.fn()` —
 * a `vi.fn()` given straight to `TestSchedulerDeps` records its raw call args
 * (which include the full `db` handle, a large/circular PGlite-backed
 * object), and a failing `expect(...).toHaveBeenCalled()`-style assertion
 * then tries to pretty-print that object, which can blow the worker's heap.
 * Track just the plain ids instead and assert on those arrays directly.
 */
interface RetryRecorder {
  resumeRetryParkedIds: number[];
}
function buildDeps(
  db: TestDb,
  overrides?: Partial<TestSchedulerDeps>,
): TestSchedulerDeps & RetryRecorder {
  const resumeRetryParkedIds: number[] = [];
  return {
    db,
    now: () => new Date("2026-06-15T12:00:00Z"),
    resumeRetryParked: (_db, opts) => {
      resumeRetryParkedIds.push(opts.agentId);
      return Promise.resolve();
    },
    isRuntimeConnected: () => true,
    ...overrides,
    resumeRetryParkedIds,
  };
}

describe("runAllRuntimeMaintenancePasses: long-idle-workers pass", () => {
  const NOW = new Date("2026-06-15T12:00:00Z");

  /** A task in the shape the scan looks for: executing, idle coordinator, idle worker. */
  async function seedNudgeableTask(
    db: TestDb,
    fixture: Awaited<ReturnType<typeof setupProjectAndRuntime>>,
    opts?: {
      status?: LegacyTaskStatus;
      workerRoleId?: string;
      coordinatorState?: AgentState;
      workerState?: AgentState;
      kind?: "regular" | "goal" | "collab";
      retention?: "standard" | "conversation";
      dormancy?: "enabled" | "disabled";
    },
  ): Promise<string> {
    const taskId = await insertQueuedTask(db, {
      projectId: fixture.projectId,
      workflowId: fixture.workflowId,
      userId: fixture.userId,

      status: opts?.status ?? "running",
    });
    if (opts?.kind !== undefined && opts.kind !== "regular") {
      await updateTaskPolicy(db, taskId, { kind: opts.kind });
    }
    if (opts?.retention !== undefined || opts?.dormancy !== undefined) {
      const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      if (!task) throw new Error("missing task");
      await updateTaskPolicy(db, taskId, {
        executionPolicy: {
          ...task.executionPolicy,
          retention: opts.retention ?? task.executionPolicy.retention,
          dormancy: opts.dormancy ?? task.executionPolicy.dormancy,
        },
      });
    }
    await insertAgent(db, {
      taskId,
      runtimeId: fixture.runtimeId,
      roleId: fixture.coordRoleId,
      state: opts?.coordinatorState ?? "idle",
      wireName: "coordinator",
    });
    await insertAgent(db, {
      taskId,
      runtimeId: fixture.runtimeId,
      roleId: opts?.workerRoleId ?? fixture.coordRoleId,
      state: opts?.workerState ?? "idle",
      wireName: "worker",
    });
    return taskId;
  }

  it("selects only tasks somebody could actually be nudged about", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupProjectAndRuntime(db);
      const eligible = await seedNudgeableTask(db, fixture);
      // A goalie's own workers count like a regular coordinator's.
      const goal = await seedNudgeableTask(db, fixture, { kind: "goal" });
      const retained = await seedNudgeableTask(db, fixture, { kind: "collab" });
      const retainedWithoutDormancy = await seedNudgeableTask(db, fixture, {
        retention: "conversation",
        dormancy: "disabled",
      });
      const standardCollab = await seedNudgeableTask(db, fixture, {
        kind: "collab",
        retention: "standard",
      });
      const eligibleIds = [eligible, goal, retained, retainedWithoutDormancy, standardCollab];
      // Each of these is excluded for its own reason.
      await seedNudgeableTask(db, fixture, { status: "planning" });
      await seedNudgeableTask(db, fixture, { coordinatorState: "working" });
      await seedNudgeableTask(db, fixture, { workerState: "working" });
      const validatorRoleId = ulid();
      await db.insert(roles).values({
        id: validatorRoleId,
        projectId: fixture.projectId,
        name: "Validator",
        description: "v",
        systemPrompt: "v",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      });
      await seedNudgeableTask(db, fixture, { workerRoleId: validatorRoleId });
      // In cooldown: nudged 5 minutes ago.
      const cooling = await seedNudgeableTask(db, fixture);
      await db.insert(events).values({
        id: ulid(NOW.getTime() - 5 * 60_000),
        taskId: cooling,
        eventType: "SystemInput",
        source: "system",
        createdAt: new Date(NOW.getTime() - 5 * 60_000),
        payload: { type: "SystemInput", kind: "long_idle_workers_nudge", text: "x" },
      });

      const rows = await readSchedulerLongIdleWorkersCandidates(db, {
        after: null,
        now: NOW,
        runtimeId: fixture.runtimeId,
      });
      expect(rows.map((r) => r.taskId).sort()).toEqual([...eligibleIds].sort());

      const justBeforeDeadline = await readSchedulerLongIdleWorkersCandidates(db, {
        after: null,
        runtimeId: fixture.runtimeId,
        now: new Date(NOW.getTime() + 25 * 60_000 - 1),
      });
      expect(justBeforeDeadline.map((r) => r.taskId).sort()).toEqual([...eligibleIds].sort());

      const atDeadline = await readSchedulerLongIdleWorkersCandidates(db, {
        after: null,
        runtimeId: fixture.runtimeId,
        now: new Date(NOW.getTime() + 25 * 60_000),
      });
      expect(atDeadline.map((r) => r.taskId).sort()).toEqual([cooling, ...eligibleIds].sort());

      // Past the cooldown the same task comes back. The scan is a filter, not a memory.
      const later = new Date(NOW.getTime() + 31 * 60_000);
      const afterCooldown = await readSchedulerLongIdleWorkersCandidates(db, {
        after: null,
        runtimeId: fixture.runtimeId,
        now: later,
      });
      expect(afterCooldown.map((r) => r.taskId).sort()).toEqual([cooling, ...eligibleIds].sort());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reads the tail after its in-pass keyset cursor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupProjectAndRuntime(db);
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) ids.push(await seedNudgeableTask(db, fixture));
      const sorted = [...ids].sort();

      const first = await readSchedulerLongIdleWorkersCandidates(db, {
        after: null,
        now: NOW,
        runtimeId: fixture.runtimeId,
      });
      expect(first.map((r) => r.taskId)).toEqual(sorted);

      // Resuming after the second id: the tail first, then back around to the head.
      const wrapped = await readSchedulerLongIdleWorkersCandidates(db, {
        after: sorted[1] ?? null,
        runtimeId: fixture.runtimeId,
        now: NOW,
      });
      expect(wrapped.map((r) => r.taskId)).toEqual(sorted.slice(2));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runAllRuntimeMaintenancePasses: stale-blocker pass", () => {
  const NOW = new Date("2026-06-15T12:00:00Z");
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

  /** An executing task whose worker raised a blocker to the coordinator `ageMinutes` ago. */
  async function seedBlockedTask(
    db: TestDb,
    fixture: Awaited<ReturnType<typeof setupProjectAndRuntime>>,
    ageMinutes: number,
    opts?: { status?: LegacyTaskStatus; completed?: boolean },
  ): Promise<{ taskId: string; blockerId: string; coordinatorId: number }> {
    const taskId = await insertQueuedTask(db, {
      projectId: fixture.projectId,
      workflowId: fixture.workflowId,
      userId: fixture.userId,

      status: opts?.status ?? "running",
    });
    const coordinatorId = await insertAgent(db, {
      taskId,
      runtimeId: fixture.runtimeId,
      roleId: fixture.coordRoleId,
      state: "working",
      wireName: "coordinator",
    });
    const workerId = await insertAgent(db, {
      taskId,
      runtimeId: fixture.runtimeId,
      roleId: fixture.coordRoleId,
      state: "idle",
      wireName: "worker",
    });
    const blockerId = ulid();
    await db.insert(todos).values({
      id: blockerId,
      taskId,
      seq: 1,
      content: "need help",
      completed: opts?.completed ?? false,
      createdByAgentId: workerId,
      kind: "blocker",
      targetType: "agent",
      targetAgentId: coordinatorId,
      createdAt: minutesAgo(ageMinutes),
    });
    return { taskId, blockerId, coordinatorId };
  }

  it("selects tasks holding a blocker that is stale and unhandled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupProjectAndRuntime(db);
      const stale = await seedBlockedTask(db, fixture, 11);
      // Excluded: too fresh, already resolved, or delegated through a child todo.
      const fresh = await seedBlockedTask(db, fixture, 5);
      await seedBlockedTask(db, fixture, 30, { completed: true });
      const delegated = await seedBlockedTask(db, fixture, 30);
      await db.insert(todos).values({
        id: ulid(),
        taskId: delegated.taskId,
        seq: 2,
        content: "fix it",
        createdByAgentId: delegated.coordinatorId,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: delegated.coordinatorId,
        parentTodoId: delegated.blockerId,
      });
      // In cooldown: nudged 5 minutes ago.
      const cooling = await seedBlockedTask(db, fixture, 40);
      await db.insert(events).values({
        id: ulid(minutesAgo(5).getTime()),
        taskId: cooling.taskId,
        eventType: "SystemInput",
        source: "system",
        createdAt: minutesAgo(5),
        payload: { type: "SystemInput", kind: "stale_blocker_nudge", text: "x" },
      });

      const read = (now: Date) =>
        readSchedulerStaleBlockersCandidates(db, {
          after: null,
          now,
          runtimeId: fixture.runtimeId,
        }).then((rows) => rows.map((r) => r.taskId).sort());

      expect(await read(NOW)).toEqual([stale.taskId]);
      // The cooldown ends exactly ten minutes after the last nudge.
      expect(await read(new Date(NOW.getTime() + 5 * 60_000 - 1))).toEqual([stale.taskId]);
      expect(await read(new Date(NOW.getTime() + 5 * 60_000))).toEqual(
        [cooling.taskId, fresh.taskId, stale.taskId].sort(),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * W4b — the two budgets a conversational task touches, which are NOT the same
 * budget and must not be conflated.
 *
 * `liveRows` is the per-runtime PHYSICAL ceiling: what the machine can actually
 * run. An unparked conversation is occupying real CPU and RAM, so it counts —
 * excluding conversations there would let N never-parking threads overcommit the
 * host. The QUEUE-slot exclusion is the correlated `activeRows` count, and a
 * conversation earns it only by actually parking: the dormancy sweep flips it to a
 * released `review`, which `isReleasedReviewSql` drops.
 */
describe("runAllRuntimeMaintenancePasses — dormancy housekeeping", () => {
  it("runs the dormancy pass with the tick's own clock, and tolerates it throwing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await setupProjectAndRuntime(db);
      const seen: Date[] = [];
      const deps = buildDeps(db, {
        sweepDormancy: (_db, opts) => {
          seen.push(opts.now);
          return Promise.resolve();
        },
      });
      await runAllRuntimeMaintenancePasses(deps);
      // One pass per tick, driven by the injected clock — not `new Date()`.
      expect(seen).toEqual([new Date("2026-06-15T12:00:00Z")]);

      // A sweep failure must not abort maintenance.
      const logs: string[] = [];
      const boom = buildDeps(db, {
        sweepDormancy: () => Promise.reject(new Error("boom")),
        log: (m) => logs.push(m),
      });
      await expect(runAllRuntimeMaintenancePasses(boom)).resolves.toBeUndefined();
      expect(logs.some((l) => l.includes("dormancy sweep failed"))).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

type TestSchedulerDeps = Omit<SchedulerRuntimeDeps, "runtimeId">;
async function runAllRuntimeMaintenancePasses(deps: TestSchedulerDeps): Promise<void> {
  const rows = await deps.db.select({ id: runtimes.id }).from(runtimes).orderBy(runtimes.id);
  for (const runtime of rows) {
    await runRuntimeSlotReleasePass({ ...deps, runtimeId: runtime.id });
    await runRuntimeRetryPass({ ...deps, runtimeId: runtime.id });
  }
}

describe("quota preference retry selection and deadlines", () => {
  it("ignores a retired row's leftover retry marker for selection and the future deadline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeFutureDeadlineSql } = await import("@/server/scheduler/runtime-pass");
      const now = new Date();
      const s = await setupProjectAndRuntime(db);
      const taskId = await insertManualTask(db, s);
      const id = await insertAgent(db, {
        ...s,
        roleId: s.coordRoleId,
        taskId,
        state: "unknown",
        retryNotBefore: new Date(now.getTime() + 3_600_000),
      });
      await db
        .update(agents)
        .set({ retryReason: "overloaded", stopReason: "retired", intentionalStopAt: now })
        .where(eq(agents.id, id));
      const deadline = await db.execute<{ due: string | null }>(
        runtimeFutureDeadlineSql({ runtimeId: s.runtimeId, passStartedAt: now }),
      );
      expect(deadline.rows[0]?.due ?? null).toBeNull();
      await db
        .update(agents)
        .set({ retryNotBefore: new Date(now.getTime() - 60_000) })
        .where(eq(agents.id, id));
      expect(
        await readSchedulerRetryResumeCandidates(db, { now, runtimeId: s.runtimeId, after: null }),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("gates queued and unqueued quota markers, including legacy markers, without blocking provider retries", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeFutureDeadlineSql } = await import("@/server/scheduler/runtime-pass");
      const now = new Date();
      for (const queued of [true, false]) {
        for (const enabled of [true, false]) {
          const s = await setupProjectAndRuntime(db);
          await db
            .update(projects)
            .set({ autoResumeOnQuota: enabled })
            .where(eq(projects.id, s.projectId));
          const taskId = queued
            ? await insertQueuedTask(db, { ...s, status: "running" })
            : await insertManualTask(db, s);
          const due = new Date(now.getTime() - 60_000);
          const future = new Date(now.getTime() + 3_600_000);
          const expected: number[] = [];
          const ids: number[] = [];
          for (const reason of ["quota_exceeded", null, "network"] as const) {
            for (const marker of [due, future, null]) {
              const id = await insertAgent(db, {
                ...s,
                roleId: s.coordRoleId,
                taskId,
                state: "errored",
                retryNotBefore: marker,
                wireName: `worker-${ids.length}`,
              });
              ids.push(id);
              await db.update(agents).set({ retryReason: reason }).where(eq(agents.id, id));
              if (marker === due && (reason === "network" || enabled)) expected.push(id);
            }
          }
          const candidates = await readSchedulerRetryResumeCandidates(db, {
            now,
            runtimeId: s.runtimeId,
            after: null,
          });
          expect(candidates.map((row) => row.agentId).sort()).toEqual(expected.sort());
          // Only quota markers remain for the future-deadline check.
          await db
            .update(agents)
            .set({ retryNotBefore: null })
            .where(eq(agents.retryReason, "network"));
          const deadline = await db.execute<{ due: string | null }>(
            runtimeFutureDeadlineSql({ runtimeId: s.runtimeId, passStartedAt: now }),
          );
          expect(
            deadline.rows[0]?.due === null ? null : new Date(deadline.rows[0]?.due ?? ""),
          ).toEqual(enabled ? future : null);
        }
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
