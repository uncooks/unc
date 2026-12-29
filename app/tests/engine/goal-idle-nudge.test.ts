import { fixtureCodePin } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
/**
 * `maybeFireGoalIdleNudge` — the one nudge a goalie gets.
 *
 * Driven through the helper export rather than `handleTaskQuiescence`, which
 * gates every runtime side effect behind `process.env.VITEST` (so a test going
 * through it would assert nothing and pass vacuously). The runtime connection
 * and `sendRuntimeCommand` are mocked, exactly as `quiescence-nudges.test.ts`
 * does, so the helper runs end to end and the resulting `SystemInput` events are
 * observable.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, like, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  taskEffects,
  runtimes,
  taskStates,
  tasks,
  todos,
} from "@/server/db/schema";
import { formatTaskRef, formatValidationFindingRef } from "@/lib/unc-ref";
import { decideFinding } from "@/server/engine/findings";
import { flushGoalieOwnerNotificationIntents } from "@/server/engine/goal-bridge";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { formatGoalPendingDecisionNudge } from "@/server/engine/messages";
import { childStatusEffects, makeWorkerValidator } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import type { TestDb } from "../helpers/db";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

/**
 * One-shot hook run on the next `agentIsAwaitingResponse` call outside a
 * transaction (the nudges' precheck), before it reads. It stages an `ask_user`
 * landing after the precheck and before the reservation transaction.
 */
const awaitingResponseHook: { next: (() => Promise<void>) | null } = { next: null };
vi.mock("@/server/engine/awaiting-response", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/awaiting-response")>();
  return {
    ...actual,
    agentIsAwaitingResponse: vi.fn(
      async (...args: Parameters<typeof actual.agentIsAwaitingResponse>) => {
        const hook = awaitingResponseHook.next;
        if (hook) {
          awaitingResponseHook.next = null;
          const answer = await actual.agentIsAwaitingResponse(...args);
          await hook();
          return answer;
        }
        return actual.agentIsAwaitingResponse(...args);
      },
    ),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  maybeFireGoalIdleNudge as reserveNudge,
  maybeFireGoalPendingDecisionNudge,
} from "@/server/engine/quiescence-nudges";

async function maybeFireGoalIdleNudge(...args: Parameters<typeof reserveNudge>) {
  const reserved = await reserveNudge(...args);
  if (reserved)
    await dispatchPendingInputsForAgent(args[0], args[2].id, {
      permitSocketAuthorityFallback: true,
    });
  return reserved;
}
beforeEach(() => {
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

afterEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
  awaitingResponseHook.next = null;
});

/** An open `ask_user` question created by the agent. */
async function openAskUser(db: TestDb, taskId: string, agentId: number) {
  await db.insert(todos).values({
    id: ulid(),
    taskId,
    seq: 99,
    content: "Which way?",
    createdByAgentId: agentId,
    kind: "question",
    targetType: "user",
    targetUser: "user_owner",
  });
}

/**
 * A live goal in exactly the state the nudge is for: `running`, target set,
 * progress under 100, an executing goal, an idle goalie on a connected
 * runtime, and no children at all.
 */
async function scaffoldIdleGoal(db: TestDb, opts?: { requirePlanApproval?: boolean }) {
  const s = await scaffoldTask(db, {
    withWorker: false,
    coordinatorState: "idle",
    ...(opts?.requirePlanApproval ? { taskStatus: "planning" as const } : {}),
  });
  await updateTaskPolicy(db, s.taskId, {
    kind: "goal",
    content: "Ship the thing",
    progressPct: 60,
    requirePlanApproval: opts?.requirePlanApproval ?? false,
  });

  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, runtimeId);
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "idle",
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .where(eq(agents.id, s.coordinator.id));
  const coord = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1))[0];
  if (!coord) throw new Error("coordinator missing");

  return { s, coord };
}

/** Insert a task under the goal. `asChild` mirrors `create_child` (`goalTaskId`); otherwise it is a backlog task a child spun
 *  off, linked by `relatedTaskId` alone. */
async function insertUnderGoal(
  db: TestDb,
  opts: {
    s: Awaited<ReturnType<typeof scaffoldTask>>;
    status: "created" | "running" | "review" | "completed";
    asChild: boolean;
    number: number;
  },
) {
  const id = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: opts.s.projectId,
      slug: `under-${String(opts.number)}`,
      number: opts.number,
      title: `Under ${String(opts.number)}`,
      content: "c",
      kind: "regular",
      createdBy: opts.s.userId,
      relatedTaskId: opts.s.taskId,
      ...(opts.asChild ? { goalTaskId: opts.s.taskId, parentTaskId: opts.s.taskId } : {}),

      ...(await fixtureCodePin(db, opts.s.projectId)),
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:goal-idle:child:${id}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: opts.s.projectId },
  });
  if (opts.status !== "created") await installLegacyTaskStatusPreset(db, id, opts.status);
  return id;
}

/** A worker agent on the GOAL task itself — the goalie's own hands. */
async function insertGoalWorker(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  state: "idle" | "working",
): Promise<number> {
  const result = await db.execute(sql`
    INSERT INTO agents (
      task_id, runtime_id, role_id, state, agent_config,
      worktree_path, branch_name, wire_name, instance_index
    ) VALUES (
      ${s.taskId}, NULL, ${s.workerRoleId}, ${state},
      ${JSON.stringify({ type: "claude", model: "sonnet" })}::jsonb, '/gw', 'gw', 'worker', 1
    )
    RETURNING id
  `);
  const rows = (Array.isArray(result) ? result : result.rows) as { id: number }[];
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("goal worker insert failed");
  return id;
}

async function goalIdleNudges(db: TestDb, taskId: string) {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
  return rows.filter((r) => {
    const p = r.payload as { kind?: string };
    return p.kind === "goal_idle_nudge";
  });
}

/**
 * Deliver everything queued for the goalie: dispatch, then report each claim
 * consumed, as the runtime would when the turn starts. Leaves the queue empty.
 */
async function consumeGoalieInputs(db: TestDb, coord: typeof agents.$inferSelect) {
  await dispatchPendingInputsForAgent(db, coord.id, { permitSocketAuthorityFallback: true });
  const rows = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, coord.id));
  for (const row of rows) {
    if (!row.deliveryAttemptId) throw new Error(`input ${row.id} was not sent`);
    expect(
      await consumeDeliveredInput(db, {
        agentId: coord.id,
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        deliveryAttemptId: row.deliveryAttemptId,
      }),
    ).toBe(true);
  }
  expect(
    await db
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, coord.id)),
  ).toEqual([]);
}

describe("maybeFireGoalIdleNudge", () => {
  it("fires when the goalie is idle with nothing running toward the goal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);

      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      const fired = await goalIdleNudges(db, s.taskId);
      expect(fired).toHaveLength(1);
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      const text = (fired[0]?.payload as { text?: string }).text ?? "";
      expect(text).toContain("create_child");
      expect(text).toContain("set_task_progress");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still fires with a `created` backlog leftover, and names the triage it needs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      // A task a child spun off and nobody triaged. It BLOCKS completion, so
      // suppressing the nudge on it would leave the goal permanently stuck with
      // no signal at all — the opposite of what this nudge is for.
      await insertUnderGoal(db, { s, status: "created", asChild: false, number: 2 });

      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      const text =
        ((await goalIdleNudges(db, s.taskId))[0]?.payload as { text?: string }).text ?? "";
      expect(text).toContain("promote_task_to_backlog");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent while a direct child is live, at progress 100, and on an unapproved plan", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Live child — work IS running.
      {
        const { s, coord } = await scaffoldIdleGoal(db);
        await insertUnderGoal(db, { s, status: "running", asChild: true, number: 2 });
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
        expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);
      }

      // A goal-owned `created` child counts as live too — the
      // scheduler is about to dispatch it.
      {
        const { s, coord } = await scaffoldIdleGoal(db);
        await insertUnderGoal(db, { s, status: "created", asChild: true, number: 2 });
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      }

      // Progress already reported as reached.
      {
        const { s, coord } = await scaffoldIdleGoal(db);
        await db.update(tasks).set({ progressPct: 100 }).where(eq(tasks.id, s.taskId));
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      }

      {
        const { s, coord } = await scaffoldIdleGoal(db);

        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      }

      // Historical user pause has no task execution authority.
      {
        const { s, coord } = await scaffoldIdleGoal(db);

        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      }

      // Goal quiescence follows its live work and pending inputs.
      {
        const { s, coord } = await scaffoldIdleGoal(db);

        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      }

      // Plan gate: same condition `create_goal_child` enforces, since that is
      // what the nudge asks for.
      {
        const { s, coord } = await scaffoldIdleGoal(db, { requirePlanApproval: true });
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
        await installExactCurrentPlanSnapshot(db, {
          planId: ulid(),
          taskId: s.taskId,
          content: "plan",
          approvalStatus: "approved",
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        // Release queues PLAN_APPROVED for the goalie; its next turn is owed.
        const [approval] = await db
          .select({ notificationId: pendingAgentInputs.notificationId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coord.id));
        expect(approval?.notificationId).toMatch(/^plan-approval:/);
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
        expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);
        await consumeGoalieInputs(db, coord);
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      }

      // Not a goal at all.
      {
        const { s, coord } = await scaffoldIdleGoal(db);
        await updateTaskPolicy(db, s.taskId, { kind: "regular" });
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("throttles: a second pass right after the first sends nothing, an old one re-arms it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);

      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      // Delivered, so only the cooldown can hold the repeat back.
      await consumeGoalieInputs(db, coord);
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      expect(await goalIdleNudges(db, s.taskId)).toHaveLength(1);

      // Inside the five-minute window it stays quiet; past it, it re-arms.
      const fired = (await goalIdleNudges(db, s.taskId))[0];
      if (!fired) throw new Error("expected a nudge event");
      await db
        .update(events)
        .set({ createdAt: new Date(Date.now() - 4 * 60 * 1000) })
        .where(eq(events.id, fired.id));
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      await db
        .update(events)
        .set({ createdAt: new Date(Date.now() - 6 * 60 * 1000) })
        .where(eq(events.id, fired.id));

      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      expect(await goalIdleNudges(db, s.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits while input is still owed to the goalie, queued or sent but not yet consumed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: coord.id,
        payload: "Start the next wave.",
        kind: "review_notice",
      });

      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      await dispatchPendingInputsForAgent(db, coord.id, { permitSocketAuthorityFallback: true });
      const [sent] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coord.id));
      expect(sent?.deliveryAttemptId).not.toBeNull();
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);

      await consumeGoalieInputs(db, coord);
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for a failed child's closed notice to reach the goalie before saying nothing is running", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      const child = await insertUnderGoal(db, {
        s,
        status: "running",
        asChild: true,
        number: 2,
      });
      // The child's terminal transaction arms the closed notice, as an agent exit does.
      await claimTaskCloseTransition(db, child, {
        status: "failed",
        cause: "agent_exit",
        commandId: `test:goal-idle:failed:${child}`,
        ingress: "scheduler",
      });
      const [notice] = await childStatusEffects(db, child);
      if (!notice) throw new Error("closed notice effect missing");
      expect(notice).toMatchObject({ status: "closed", parentTaskId: s.taskId });

      // The child no longer counts as running, but its notice has not run yet.
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);

      await runEffectSweep(db, { effectIds: [notice.effect.id] });
      const [settled] = await db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(eq(taskEffects.id, notice.effect.id));
      expect(settled?.state).toBe("succeeded");
      // The closed notice is now queued for the goalie, which still owes it a turn.
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);

      await consumeGoalieInputs(db, coord);
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("says nothing while the goalie's own workers are still at it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- a worker mid-turn on the goal task ---
      {
        const { s, coord } = await scaffoldIdleGoal(db);
        const workerId = await insertGoalWorker(db, s, "working");

        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
        expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);

        await db.update(agents).set({ state: "idle" }).where(eq(agents.id, workerId));
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      }

      // --- gone (unknown, then errored) but still holding its assignment ---
      {
        const { s, coord } = await scaffoldIdleGoal(db);
        const workerId = await insertGoalWorker(db, s, "idle");
        const assignmentId = ulid();
        await db.insert(todos).values({
          id: assignmentId,
          taskId: s.taskId,
          seq: 1,
          content: "draft the next wave",
          createdByAgentId: coord.id,
          kind: "assignment",
          targetType: "agent",
          targetAgentId: workerId,
        });
        await db.update(agents).set({ state: "unknown" }).where(eq(agents.id, workerId));

        // A dead worker is not working, but only its target can finish that
        // assignment — the wave is not back with the goalie yet.
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);

        await db.update(agents).set({ state: "errored" }).where(eq(agents.id, workerId));
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);

        await db.update(todos).set({ completed: true }).where(eq(todos.id, assignmentId));
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      }

      // --- idle, but the goalie has not taken its assignment back ---
      {
        const { s, coord } = await scaffoldIdleGoal(db);
        const workerId = await insertGoalWorker(db, s, "idle");
        const assignmentId = ulid();
        await db.insert(todos).values({
          id: assignmentId,
          taskId: s.taskId,
          seq: 1,
          content: "draft the next wave",
          createdByAgentId: coord.id,
          kind: "assignment",
          targetType: "agent",
          targetAgentId: workerId,
        });

        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
        expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);

        await db.update(todos).set({ completed: true }).where(eq(todos.id, assignmentId));
        expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not fire for a goalie that is working, dreaming, or on a disconnected runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);

      expect(await maybeFireGoalIdleNudge(db, s.taskId, { ...coord, state: "working" })).toBe(
        false,
      );
      expect(
        await maybeFireGoalIdleNudge(db, s.taskId, { ...coord, dreamingRequestedAt: new Date() }),
      ).toBe(false);

      await db
        .update(runtimes)
        .set({ connectionLeaseAt: null })
        .where(eq(runtimes.id, coord.runtimeId ?? ""));
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);
      expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks the goalie under the goal lock instead of trusting the idle snapshot", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await scaffoldIdleGoal(db);
      await expectStaleGoalieSuppresses(db, s.taskId, coord, () =>
        maybeFireGoalIdleNudge(db, s.taskId, coord),
      );
      expect(await goalIdleNudges(db, s.taskId)).toHaveLength(0);
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * Each case leaves the caller's idle snapshot untouched while the goalie's row
 * (or its questions) moves on before the reservation, then restores it.
 */
async function expectStaleGoalieSuppresses(
  db: TestDb,
  taskId: string,
  coord: typeof agents.$inferSelect,
  fire: () => Promise<boolean>,
) {
  await db.update(agents).set({ state: "working" }).where(eq(agents.id, coord.id));
  expect(await fire()).toBe(false);
  await db.update(agents).set({ state: "idle" }).where(eq(agents.id, coord.id));

  await db.update(agents).set({ dreamingRequestedAt: new Date() }).where(eq(agents.id, coord.id));
  expect(await fire()).toBe(false);
  await db.update(agents).set({ dreamingRequestedAt: null }).where(eq(agents.id, coord.id));

  await db
    .update(agents)
    .set({ executionGeneration: coord.executionGeneration + 1 })
    .where(eq(agents.id, coord.id));
  expect(await fire()).toBe(false);
  await db
    .update(agents)
    .set({ executionGeneration: coord.executionGeneration })
    .where(eq(agents.id, coord.id));

  // `ask_user` lands after the precheck read and before the reservation.
  awaitingResponseHook.next = () => openAskUser(db, taskId, coord.id);
  expect(await fire()).toBe(false);
  await db
    .update(todos)
    .set({ completed: true })
    .where(and(eq(todos.taskId, taskId), eq(todos.kind, "question")));
}

/**
 * The idle goal plus one live direct child whose coordinator escalated a
 * finding to the goalie. `deliver` flushes the owner intent and drains the
 * goalie's queue, which is when the goalie has read the escalation.
 */
async function scaffoldGoalWithEscalation(db: TestDb) {
  const { s, coord } = await scaffoldIdleGoal(db);
  const child = await scaffoldTask(db, {
    accountId: s.accountId,
    userId: s.userId,
    taskNumber: 2,
    taskSlug: "goal-child",
    taskStatus: "running",
    coordinatorState: "idle",
    workerState: "idle",
  });
  await db
    .update(tasks)
    .set({
      ...(await fixtureCodePin(db, s.projectId)),
      projectId: s.projectId,
      goalTaskId: s.taskId,
      parentTaskId: s.taskId,
      relatedTaskId: s.taskId,
    })
    .where(eq(tasks.id, child.taskId));
  child.projectId = s.projectId;
  if (!child.worker) throw new Error("child validator missing");
  await makeWorkerValidator(db, child.workerRoleId);
  const result = await seedSubmittedResultV2(db, child.taskId);
  const round = await seedValidationRound(db, child, {
    target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
    status: "settled",
    settlementReason: "fixture settled",
    passes: [
      {
        kind: "result",
        status: "completed",
        requestedRoleId: child.workerRoleId,
        requestedRoleSlug: "worker",
        purpose: "fresh",
        isReverification: false,
        requesterKind: "system",
        validatorAgentId: child.worker.id,
        result: "Validation complete",
      },
    ],
  });
  const pass = round.passes[0];
  if (!pass) throw new Error("child validation pass missing");
  const seeded = await seedValidationFinding(db, child, {
    validationId: pass.id,
    title: "Authorize the rule-1 selection changes",
    decisionStatus: "suggested",
  });
  await decideFinding(db, {
    findingId: seeded.findingId,
    commandId: "coordinator-escalates",
    actor: { kind: "coordinator", agentId: child.coordinator.id },
    decision: "needs_decision",
    comment: "Rule 1 needs the owner's word",
    options: ["Extend rule 1.", "Keep rule 1 as approved."],
  });
  const findingRef = formatValidationFindingRef(s.projectSlug, pass.number, 1);
  const childRef = formatTaskRef(s.projectSlug, 2);
  async function deliver() {
    expect(await flushGoalieOwnerNotificationIntents(db, { taskId: child.taskId })).toBe(1);
    await dispatchPendingInputsForAgent(db, coord.id, { permitSocketAuthorityFallback: true });
    const [notice] = await db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, coord.id),
          like(pendingAgentInputs.notificationId, "finding-decision:%"),
        ),
      );
    if (!notice?.deliveryAttemptId) throw new Error("escalation notice was not sent");
    // Sent is not seen: until the runtime reports consumption the goalie has not read it.
    expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
    expect(
      await consumeDeliveredInput(db, {
        agentId: coord.id,
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        deliveryAttemptId: notice.deliveryAttemptId,
      }),
    ).toBe(true);
  }
  return { s, coord, child, findingId: seeded.findingId, findingRef, childRef, deliver };
}

async function pendingDecisionNudges(db: TestDb, taskId: string) {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
  return rows.filter(
    (r) => (r.payload as { kind?: string }).kind === "goal_pending_decision_nudge",
  );
}

describe("maybeFireGoalPendingDecisionNudge", () => {
  it("excludes a user-managed child from pending finding nudges and settles its old owner intent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, child } = await scaffoldGoalWithEscalation(db);
      await db.update(tasks).set({ userManaged: true }).where(eq(tasks.id, child.taskId));
      expect(await flushGoalieOwnerNotificationIntents(db, { taskId: child.taskId })).toBe(0);
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      expect(await pendingDecisionNudges(db, s.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reminds an idle goalie of a delivered, unanswered child escalation, every 5 minutes at most", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, findingRef, childRef, deliver } = await scaffoldGoalWithEscalation(db);
      // Not yet seen: the escalation is still queued for the goalie.
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      await deliver();

      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(true);
      const [fired] = await pendingDecisionNudges(db, s.taskId);
      const text = (fired?.payload as { text?: string } | undefined)?.text ?? "";
      expect(text).toBe(
        formatGoalPendingDecisionNudge({
          items: [{ childRef, findingRef, title: "Authorize the rule-1 selection changes" }],
        }),
      );
      const [queued] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, fired?.id ?? ""));
      expect(queued).toMatchObject({
        targetAgentId: coord.id,
        kind: "goal_pending_decision_nudge",
      });
      // The live child keeps the goal-idle nudge silent.
      expect(await maybeFireGoalIdleNudge(db, s.taskId, coord)).toBe(false);

      // Delivered, so only the cooldown can hold the repeat back.
      await consumeGoalieInputs(db, coord);
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      if (!fired) throw new Error("expected a nudge event");
      await db
        .update(events)
        .set({ createdAt: new Date(Date.now() - 4 * 60 * 1000) })
        .where(eq(events.id, fired.id));
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      await db
        .update(events)
        .set({ createdAt: new Date(Date.now() - 6 * 60 * 1000) })
        .where(eq(events.id, fired.id));
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(true);
      expect(await pendingDecisionNudges(db, s.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent while the goalie asks the user, and once the decision is recorded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, findingId, deliver } = await scaffoldGoalWithEscalation(db);
      await deliver();
      await openAskUser(db, s.taskId, coord.id);
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      await db
        .update(todos)
        .set({ completed: true })
        .where(and(eq(todos.taskId, s.taskId), eq(todos.kind, "question")));

      await decideFinding(db, {
        findingId,
        commandId: "user-rejects",
        actor: { kind: "user", userId: s.userId },
        decision: "reject",
        comment: "Rule 1 stays as approved",
      });
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      expect(await pendingDecisionNudges(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits while other input is still owed to the goalie", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, deliver } = await scaffoldGoalWithEscalation(db);
      await deliver();
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: coord.id,
        payload: "A goal child settled into review.",
        kind: "review_notice",
      });
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      expect(await pendingDecisionNudges(db, s.taskId)).toHaveLength(0);

      await consumeGoalieInputs(db, coord);
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent once the goal leaves execute or the child closes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, child, deliver } = await scaffoldGoalWithEscalation(db);
      await deliver();
      await db.update(taskStates).set({ phase: "plan" }).where(eq(taskStates.taskId, s.taskId));
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));
      await db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "abandoned",
          closureCause: "user",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, child.taskId));
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(false);
      expect(await pendingDecisionNudges(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks the goalie under the goal lock instead of trusting the idle snapshot", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, deliver } = await scaffoldGoalWithEscalation(db);
      await deliver();
      await expectStaleGoalieSuppresses(db, s.taskId, coord, () =>
        maybeFireGoalPendingDecisionNudge(db, s.taskId, coord),
      );
      expect(await pendingDecisionNudges(db, s.taskId)).toHaveLength(0);
      expect(await maybeFireGoalPendingDecisionNudge(db, s.taskId, coord)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
