import { normalizeValidatorRoleSlug } from "@/server/engine/validator-selection";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import {
  tasks,
  agents,
  runtimes,
  userNotifications,
  validations,
  taskStates,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { submitResult } from "@/server/engine/results/service";
import {
  sweepDeferredValidationAdmissions,
  terminalizeValidationReservationsForRuntimesInTransaction,
} from "@/server/engine/validation-rounds";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { okJson, type RunMutationTool, type RunTool } from "@/server/mcp/register-tools";
import { registerValidatorTools } from "@/server/mcp/tools/validator";
import { refreshRuntimeConnectionLease } from "@/server/runtime/connection-lease";
import { runDueWorkJobBatch } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import { must } from "../helpers/assert";
import {
  scaffoldTask,
  createValidatorTopology,
  buildMcpSession,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { raiseTestNotification } from "../helpers/notifications";
import {
  deadlockCount,
  firstTransaction,
  installTriggerGate,
  nowaitProbe,
  transactions,
} from "../helpers/postgres-lock-probes";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { completeValidationPass } from "@/server/engine/validation";
import { openPlannedReverification } from "../helpers/planned-reverification";
import {
  createPostgresTestEnv,
  describePostgres,
  barrier,
  type PostgresSession,
} from "../helpers/postgres";

const background = vi.hoisted(() => ({ dropped: null as string[] | null }));
vi.mock("@/server/engine/background", async (original) => {
  const actual = await original<typeof import("@/server/engine/background")>();
  return {
    ...actual,
    runInBackground: (label: string, fn: () => Promise<void>) => {
      if (background.dropped) background.dropped.push(label);
      else actual.runInBackground(label, fn);
    },
  };
});

describePostgres("partial settlement versus sibling completion", () => {
  let env: Awaited<ReturnType<typeof createPostgresTestEnv>>;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_partial", schema: { kind: "app" } });
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  it("does not deadlock while an MCP completion owns its session task", async () => {
    const seed = await env.session("seed");
    const actor = await env.session("fenced sibling");
    const lost = await env.session("unavailable partial");
    const s = await scaffoldTask(seed.db, {
      taskStatus: "planning",
      withWorker: false,
      requirePlanApproval: true,
    });
    const topology = await createValidatorTopology(seed.db, s, { freezeExecution: true, count: 2 });
    const planId = crypto.randomUUID();
    await installExactCurrentPlanSnapshot(seed.db, {
      taskId: s.taskId,
      planId,
      content: "Review plan",
    });
    const r = await openRound(seed.db, {
      target: { kind: "plan", taskId: s.taskId, planId },
      requester: { kind: "user", validatorOwnerTaskId: s.taskId, requesterUserId: s.userId },
      passes: topology.validators.map((v) => ({
        validatorAgentId: v.agent.id,
        assignment: "Review",
        roleSlug: normalizeValidatorRoleSlug(v.roleName),
      })),
    });
    const [a, b] = r.validations;
    if (!a || !b) throw new Error("validation fixtures missing");
    const { todoId, validatorAgentId, validatorWireName } = b;
    if (!todoId || !validatorAgentId || !validatorWireName)
      throw new Error("validator binding missing");
    const held = barrier(),
      resume = barrier();
    const sibling = topology.validators[1];
    if (!sibling) throw new Error("sibling validator missing");
    const session = buildMcpSession(s, "worker", {
      agent: { ...sibling.agent, roleId: sibling.roleId, isValidator: true },
      requirePlanApproval: true,
    });
    const completing = withRuntimeMcpMutationFence(
      actor.db,
      session,
      "complete_validation",
      async (tx) => {
        // The production MCP fence acquires this task row before invoking completion.
        held.release();
        await resume.wait;
        return completeValidationPass(tx, {
          validationId: b.validationId,
          todoId,
          senderAgentId: validatorAgentId,
          senderWire: validatorWireName,
          commandId: "complete-b",
          summary: "No findings",
        });
      },
    );
    await held.wait;
    const settling = settleRoundIfTerminal(lost.db, {
      validationId: a.validationId,
      status: "unavailable",
      unavailableReason: "Validator unavailable",
    });
    const outcomes = Promise.allSettled([settling, completing]);
    try {
      expect(await env.waitUntilBlocked(lost)).toContain(actor.pid);
    } finally {
      resume.release();
    }
    const result = await outcomes;
    expect(result.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    expect(
      await seed.db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, a.validationId)),
    ).toEqual([{ status: "unavailable" }]);
    expect(
      await seed.db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, b.validationId)),
    ).toEqual([{ status: "completed" }]);
    expect(
      await seed.db
        .select({ gate: taskStates.planGate })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId)),
    ).toEqual([{ gate: "awaiting_user" }]);
    await Promise.all([seed.end(), actor.end(), lost.end()]);
  }, 120_000);
});

describePostgres("runtime deletion and task-first MCP authority", () => {
  let env: Awaited<ReturnType<typeof createPostgresTestEnv>>;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_runtime", schema: { kind: "app" } });
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  it("does not invert the task/agent lock order", async () => {
    const seed = await env.session("seed"),
      actor = await env.session("MCP authority"),
      deleter = await env.session("runtime deletion");
    const s = await scaffoldTask(seed.db, { taskStatus: "running", withWorker: false });
    const runtimeId = crypto.randomUUID();
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: "Runtime",
      apiKeyHash: "0".repeat(64),
      status: "disconnected",
    });
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    const held = barrier(),
      resume = barrier();
    const calling = actor.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, s.taskId)).for("update");
      held.release();
      await resume.wait;
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .for("update");
    });
    await held.wait;
    const publication = captureValidationEntityPublication(deleter.db);
    const deleting = deleter.db.transaction(async (tx) => {
      await terminalizeValidationReservationsForRuntimesInTransaction(tx, [runtimeId], publication);
      await tx.delete(runtimes).where(eq(runtimes.id, runtimeId));
    });
    const outcomes = Promise.allSettled([calling, deleting]);
    try {
      expect(await env.waitUntilBlocked(deleter)).toContain(actor.pid);
    } finally {
      resume.release();
    }
    const result = await outcomes;
    expect(result.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    await publication.publish();
    expect(
      await seed.db.select({ id: runtimes.id }).from(runtimes).where(eq(runtimes.id, runtimeId)),
    ).toEqual([]);
    await Promise.all([seed.end(), actor.end(), deleter.end()]);
  }, 120_000);
});

describePostgres("validation completion on a shared runtime", () => {
  let env: Awaited<ReturnType<typeof createPostgresTestEnv>>;
  let seed: PostgresSession;
  let taskNumber = 0;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_shared", schema: { kind: "app" } });
    seed = await env.session("seed", { eager: true });
  }, 180_000);
  afterEach(async () => {
    background.dropped = null;
    await flushBackgroundWork();
  });
  afterAll(async () => {
    await env.destroy();
  });

  async function runtime(accountId: string, name: string) {
    const { runtimeId } = await createTestRuntime(seed.db, { accountId, name });
    return connectTestRuntime(seed.db, runtimeId, { localReady: false });
  }

  async function taskIn(goal: ScaffoldResult, slug: string, runtimeId?: string) {
    taskNumber += 1;
    const task = await scaffoldTask(seed.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber,
      taskSlug: `${slug}-${String(taskNumber)}`,
      withWorker: false,
      coordinatorState: "idle",
      ...(runtimeId ? { withRuntime: { coordinatorRuntimeId: runtimeId } } : {}),
    });
    await updateTaskPolicy(seed.db, task.taskId, {
      projectId: goal.projectId,
      deliveryCode: "not_required",
      validationEffort: "off",
    });
    task.projectId = goal.projectId;
    return task;
  }

  /**
   * A goal reviewer on runtime A with a running Result pass for a child pinned
   * to runtime B, whose verdict goes to the goalie on runtime C. The goal has no
   * Result round of its own. With `queued`, the same reviewer also owes a repair
   * review to a second child. With `own`, the first task is a regular one and
   * the reviewer checks that task's own Result, so the round is its own.
   */
  async function review(options: { queued?: boolean; own?: boolean } = {}) {
    taskNumber += 1;
    const goal = await scaffoldTask(seed.db, {
      taskNumber,
      taskSlug: `goal-${String(taskNumber)}`,
      withWorker: false,
      coordinatorState: "idle",
    });
    await updateTaskPolicy(
      seed.db,
      goal.taskId,
      options.own ? { deliveryCode: "not_required", validationEffort: "off" } : { kind: "goal" },
    );
    const a = await runtime(goal.accountId, "reviewer runtime");
    const b = await runtime(goal.accountId, "child runtime");
    const c = await runtime(goal.accountId, "goalie runtime");
    await seed.db
      .update(agents)
      .set({ runtimeId: c.runtimeId })
      .where(eq(agents.id, goal.coordinator.id));
    const topology = await createValidatorTopology(seed.db, goal, {
      freezeExecution: true,
      count: 1,
      runtimeIds: [a.runtimeId],
      sessionIds: [`review-${goal.taskId}`],
    });
    const reviewer = must(topology.validators[0], "goal reviewer");
    const requester = {
      kind: "goalie" as const,
      validatorOwnerTaskId: goal.taskId,
      requestedByAgentId: goal.coordinator.id,
      requesterTaskId: goal.taskId,
    };
    const goalChild = async (slug: string, pinned?: string) => {
      const child = await taskIn(goal, slug);
      await updateTaskPolicy(seed.db, child.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      if (pinned)
        await seed.db.update(tasks).set({ runtimeId: pinned }).where(eq(tasks.id, child.taskId));
      return child;
    };
    const child = options.own ? goal : await goalChild("child", b.runtimeId);
    const result = await seedSubmittedResultV2(seed.db, child.taskId);
    const opened = await openRound(seed.db, {
      target: { kind: "result", taskId: child.taskId, ...result },
      requester: options.own ? { kind: "system", validatorOwnerTaskId: goal.taskId } : requester,
      passes: [{ assignment: "Review the Result" }],
    });
    const running = must(opened.validations[0], "running pass");
    expect(running).toMatchObject({ status: "running", validatorAgentId: reviewer.agent.id });
    const notification = await raiseTestNotification(seed.db, child);
    // Clear the notification deadline so the completion must rearm it.
    await seed.db
      .update(userNotifications)
      .set({ conditionCheckAt: null })
      .where(eq(userNotifications.id, notification.id));

    let repair: { id: string; roundId: string; taskId: string } | undefined;
    if (options.queued) {
      const second = await goalChild("repair");
      const submitted = await seedSubmittedResultV2(seed.db, second.taskId, { attemptNumber: 2 });
      const settled = await seedValidationRound(seed.db, second, {
        target: {
          targetKind: "result",
          resultId: submitted.resultId,
          attemptId: must(submitted.attemptIds[0], "first attempt"),
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: reviewer.agent.id,
            requestedRoleId: reviewer.roleId,
            requestedRoleSlug: reviewer.roleName,
            requesterKind: "goalie",
            requesterTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
            purpose: "fresh",
            isReverification: false,
          },
        ],
      });
      await seedValidationFinding(seed.db, second, {
        validationId: must(settled.passes[0], "settled pass").id,
        severity: "MAJOR",
        decision: "answer",
        decisionStatus: "resolved",
      });
      const round = must(
        await openPlannedReverification(seed.db, {
          target: { kind: "result", taskId: second.taskId, ...submitted },
          commandId: `repair-${second.taskId}`,
        }),
        "repair round",
      );
      const [pass] = await seed.db
        .select()
        .from(validations)
        .where(eq(validations.roundId, round.roundId));
      const queued = must(pass, "repair pass");
      expect(queued).toMatchObject({ status: "queued", validatorAgentId: reviewer.agent.id });
      repair = { id: queued.id, roundId: round.roundId, taskId: second.taskId };
    }
    await flushBackgroundWork();
    // No runtime has a wakeup row, so a producer would have to insert one.
    await seed.query("DELETE FROM scheduler_wakeups WHERE runtime_id = ANY($1)", [
      [a.runtimeId, b.runtimeId, c.runtimeId],
    ]);
    // The reviewer reports from a live process, so its completion recycles it.
    const [reviewerRow] = await seed.db
      .update(agents)
      .set({ pid: 4242, turnIncarnationId: randomUUID() })
      .where(eq(agents.id, reviewer.agent.id))
      .returning();
    return {
      goal,
      child,
      a,
      b,
      c,
      reviewer: must(reviewerRow, "reviewer row"),
      reviewerRole: { roleId: reviewer.roleId, roleName: reviewer.roleName },
      running,
      roundId: opened.roundId,
      repair,
      notificationId: notification.id,
    };
  }

  type Review = Awaited<ReturnType<typeof review>>;

  /** The registered `complete_validation` handler under the production fence; errors propagate. */
  function complete(session: PostgresSession, f: Review, options: { rollback?: boolean } = {}) {
    type Handler = (
      input: Record<string, JsonValue>,
      extra: { requestId: string },
    ) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: object, handler: Handler) {
        handlers.set(name, handler);
        return {};
      },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the fake server narrows SDK callback internals at the registration boundary
    } as unknown as McpServer;
    const validator = buildMcpSession(f.goal, "worker", {
      agent: { ...f.reviewer, ...f.reviewerRole, isValidator: true },
    });
    const passthrough: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);
    const fenced: RunMutationTool = async (name, _input, fn, fence) =>
      okJson(
        (await withRuntimeMcpMutationFence(
          session.db,
          validator,
          name,
          async (tx) => {
            const value = await fn(tx);
            if (options.rollback) throw new Error("completion rolled back");
            return value;
          },
          fence,
        )) as JsonValue,
      );
    registerValidatorTools(server, session.db, validator, passthrough, fenced);
    return must(handlers.get("complete_validation"), "complete_validation")(
      { summary: "Child verified" },
      { requestId: ulid() },
    );
  }

  /**
   * Run `during` while the completion waits: in the write that finishes its
   * pass, in its due-work write, or at its commit. By the due-work write it
   * holds every owner and due-work lock it takes before the project card.
   */
  async function whileParked(
    completer: PostgresSession,
    f: Review,
    during: (completion: Promise<object>) => Promise<void>,
    at: "pass" | "due work" | "commit" = "due work",
  ) {
    const keeper = await env.session("completion gate");
    const gate =
      at === "due work"
        ? await installTriggerGate(
            keeper,
            "user_notifications",
            "UPDATE",
            `NEW.id = '${f.notificationId}' AND NEW.condition_check_at IS DISTINCT FROM OLD.condition_check_at`,
          )
        : await installTriggerGate(
            keeper,
            "validations",
            "UPDATE",
            `NEW.id = '${f.running.validationId}' AND NEW.status = 'completed' AND OLD.status <> 'completed'`,
            at === "commit" ? "COMMIT" : "BEFORE",
          );
    await gate.close();
    const completion = complete(completer, f);
    const settled = Promise.allSettled([completion]);
    try {
      expect(await env.waitUntilBlocked(completer, { operation: completion })).toContain(
        keeper.pid,
      );
      await during(completion);
    } finally {
      await gate.open();
      await settled;
      await gate.drop();
      await keeper.end();
    }
    await expect(completion).resolves.not.toHaveProperty("isError");
  }

  async function deleteRuntime(session: PostgresSession, f: Review, id: string) {
    const now = new Date();
    await runtimeRouter
      .createCaller({
        db: session.db,
        session: {
          session: {
            id: ulid(),
            userId: f.goal.userId,
            token: "shared-runtime",
            createdAt: now,
            updatedAt: now,
            expiresAt: new Date(now.getTime() + 86_400_000),
            activeOrganizationId: f.goal.accountId,
          },
          user: {
            id: f.goal.userId,
            name: "test",
            email: "shared-runtime@test.local",
            emailVerified: true,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      })
      .delete({ id });
  }

  const passStatus = async (id: string) =>
    (
      await env.readCommitted<{ status: string; unavailable_code: string | null }>(
        "SELECT status, unavailable_code FROM validations WHERE id = $1",
        [id],
      )
    )[0];
  const roundStatus = async (id: string) =>
    (
      await env.readCommitted<{ status: string }>(
        "SELECT status FROM validation_rounds WHERE id = $1",
        [id],
      )
    )[0]?.status;
  const completedEvents = async (taskId: string) =>
    (
      await env.readCommitted(
        "SELECT id FROM events WHERE task_id = $1 AND event_type = 'ValidationCompleted'",
        [taskId],
      )
    ).length;
  const assignmentInputs = async (passId: string) =>
    (
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE id = $1", [
        `validation:${passId}:assignment`,
      ])
    ).length;
  const wokenRuntimes = async (f: Review) =>
    (
      await env.readCommitted<{ runtime_id: string }>(
        "SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id = ANY($1)",
        [[f.a.runtimeId, f.b.runtimeId, f.c.runtimeId]],
      )
    )
      .map((row) => row.runtime_id)
      .sort();

  /** One finished review: pass, round, event, notice and due work, each once. */
  async function expectCompleted(f: Review) {
    expect(await passStatus(f.running.validationId)).toEqual({
      status: "completed",
      unavailable_code: null,
    });
    expect(await roundStatus(f.roundId)).toBe("settled");
    expect(await completedEvents(f.child.taskId)).toBe(1);
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE notification_id = $1", [
        `validation-round:${f.roundId}:settlement`,
      ]),
    ).toHaveLength(1);
  }

  it("lets a heartbeat and another submission commit while a completion holds its due work", async () => {
    const f = await review({ own: true });
    const other = await taskIn(f.goal, "other", f.a.runtimeId);
    const log: string[] = [];
    const submitted: string[] = [];
    const completer = await env.session("completion", { onQuery: (query) => log.push(query) });
    const heartbeat = await env.session("heartbeat");
    const submitter = await env.session("submission", {
      onQuery: (query) => submitted.push(query),
    });
    await whileParked(completer, f, async () => {
      expect(
        await nowaitProbe(
          heartbeat,
          "SELECT id FROM runtimes WHERE id = $1 FOR NO KEY UPDATE NOWAIT",
          [f.a.runtimeId],
        ),
      ).toBe("acquired");
      expect(
        await refreshRuntimeConnectionLease(
          heartbeat.db,
          f.a.runtimeId,
          f.a.connectionId,
          f.a.activeConnectionSeq,
        ),
      ).toBe(true);
      await submitResult(
        submitter.db,
        {
          taskId: other.taskId,
          projectId: other.projectId,
          coordinatorAgentId: other.coordinator.id,
          executionGeneration: 0,
        },
        { commandId: ulid(), summary: "Submitted beside a completion", include: [] },
      );
      expect((await passStatus(f.running.validationId))?.status).toBe("running");
    });
    await flushBackgroundWork();

    // The submission went through the lock a completion would have held.
    expect(submitted.some((query) => /from "runtimes"[\s\S]*for no key update/i.test(query))).toBe(
      true,
    );
    const fenced = firstTransaction(log);
    expect(
      fenced.filter((query) => /from "runtimes"[\s\S]*for (no key )?update/i.test(query)),
    ).toEqual([]);
    expect(fenced.filter((query) => /insert into "scheduler_wakeups"/i.test(query))).toEqual([]);
    expect(
      transactions(log).some((statements) =>
        statements.some((query) => /insert into "scheduler_wakeups"/i.test(query)),
      ),
    ).toBe(true);
    await expectCompleted(f);
    expect(await wokenRuntimes(f)).toContain(f.a.runtimeId);
    expect(
      await env.readCommitted(
        "SELECT id FROM user_notifications WHERE id = $1 AND condition_check_at IS NOT NULL",
        [f.notificationId],
      ),
    ).toHaveLength(1);
    for (const taskId of [f.child.taskId, other.taskId])
      expect(
        await env.readCommitted(
          "SELECT id FROM result_attempts WHERE task_id = $1 AND state = 'submitted'",
          [taskId],
        ),
      ).toHaveLength(1);
  }, 120_000);

  it.each(
    (["pass", "due work"] as const).flatMap((at) =>
      (["a", "b", "c"] as const).map((target) => ({ at, target })),
    ),
  )(
    "does not deadlock with deletion of runtime $target behind a completion parked in its $at write",
    async ({ at, target }) => {
      const f = await review();
      const doomed = f[target].runtimeId;
      const completer = await env.session("completion");
      const deleter = await env.session("deletion");
      const before = await deadlockCount(env, [completer, deleter]);
      let deletion: Promise<void> | undefined;
      const duringPark = async () => {
        deletion = deleteRuntime(deleter, f, doomed);
        void deletion.catch(() => undefined);
        await env.waitUntilBlockedBy([deleter], completer);
      };
      await whileParked(completer, f, duringPark, at);
      await deletion;
      await flushBackgroundWork();
      expect(await deadlockCount(env, [completer, deleter])).toBe(before);
      await expectCompleted(f);
      expect(await env.readCommitted("SELECT id FROM runtimes WHERE id = $1", [doomed])).toEqual(
        [],
      );
      // The completion wakes all three; only the deleted runtime misses out.
      expect(await wokenRuntimes(f)).toEqual(
        [f.a.runtimeId, f.b.runtimeId, f.c.runtimeId].filter((id) => id !== doomed).sort(),
      );
    },
    120_000,
  );

  it.each([{ own: false }, { own: true }])(
    "holds the gate of every runtime it locks (%o)",
    async (options) => {
      const f = await review(options);
      const extra = await runtime(f.goal.accountId, "child coordinator runtime");
      await seed.db
        .update(tasks)
        .set({ runtimeId: f.c.runtimeId })
        .where(eq(tasks.id, f.goal.taskId));
      await seed.db
        .update(agents)
        .set({ runtimeId: extra.runtimeId })
        .where(and(eq(agents.id, f.child.coordinator.id), isNull(agents.runtimeId)));
      await seed.db
        .update(agents)
        .set({ pid: 4243, turnIncarnationId: randomUUID(), state: "idle" })
        .where(and(inArray(agents.taskId, [f.goal.taskId, f.child.taskId]), isNull(agents.pid)));
      const completer = await env.session("completion");
      const probe = await env.session("probe");
      const state = (table: string, column: string, id: string) =>
        nowaitProbe(probe, `SELECT 1 FROM ${table} WHERE ${column} = $1 FOR UPDATE NOWAIT`, [id]);
      const locked: string[] = [];
      const ungated: string[] = [];
      await whileParked(
        completer,
        f,
        async () => {
          for (const { runtimeId } of [f.a, f.b, f.c, extra]) {
            if ((await state("runtimes", "id", runtimeId)) !== "locked") continue;
            locked.push(runtimeId);
            if ((await state("runtime_authority_gates", "runtime_id", runtimeId)) !== "locked")
              ungated.push(runtimeId);
          }
        },
        "commit",
      );
      // The recycle of the live reviewer always reaches its runtime.
      expect(locked).toContain(f.a.runtimeId);
      expect(ungated).toEqual([]);
    },
    120_000,
  );

  it("settles a queued pass when its runtime is deleted before the promotion", async () => {
    const f = await review({ queued: true });
    const repair = must(f.repair, "repair pass");
    const completer = await env.session("completion");
    const deleter = await env.session("deletion");
    const before = await deadlockCount(env, [completer, deleter]);
    let deletion: Promise<void> | undefined;
    await whileParked(completer, f, async () => {
      deletion = deleteRuntime(deleter, f, f.a.runtimeId);
      void deletion.catch(() => undefined);
      await env.waitUntilBlockedBy([deleter], completer);
    });
    await deletion;
    await flushBackgroundWork();
    expect(await deadlockCount(env, [completer, deleter])).toBe(before);
    await expectCompleted(f);
    expect(await passStatus(repair.id)).toEqual({
      status: "unavailable",
      unavailable_code: "runtime_deleted",
    });
    expect(await roundStatus(repair.roundId)).not.toBe("running");
    expect(await assignmentInputs(repair.id)).toBe(0);
    expect(
      await env.readCommitted(
        `SELECT t.id FROM todos t JOIN validations v ON v.assignment_todo_id = t.id
          WHERE v.id = $1 AND NOT t.completed`,
        [repair.id],
      ),
    ).toEqual([]);
  }, 120_000);

  it("commits before a busy runtime lets the queued pass start", async () => {
    const f = await review({ queued: true });
    const repair = must(f.repair, "repair pass");
    const completer = await env.session("completion");
    const holder = await env.session("runtime holder");
    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR NO KEY UPDATE", [
        f.a.runtimeId,
      ]);
      await complete(completer, f);
      await expectCompleted(f);
      await env.waitUntilBlockedBy([completer], holder);
      expect((await passStatus(repair.id))?.status).toBe("queued");
    } finally {
      await holder.query("ROLLBACK");
    }
    await flushBackgroundWork();
    expect((await passStatus(repair.id))?.status).toBe("running");
    expect(await assignmentInputs(repair.id)).toBe(1);
  }, 120_000);

  it("promotes nothing when the completion rolls back", async () => {
    const f = await review({ queued: true });
    const repair = must(f.repair, "repair pass");
    const completer = await env.session("completion");
    await expect(complete(completer, f, { rollback: true })).rejects.toThrow(
      "completion rolled back",
    );
    await flushBackgroundWork();
    expect((await passStatus(f.running.validationId))?.status).toBe("running");
    expect((await passStatus(repair.id))?.status).toBe("queued");
    expect(await completedEvents(f.child.taskId)).toBe(0);
    expect(await assignmentInputs(repair.id)).toBe(0);
    expect(await wokenRuntimes(f)).toEqual([]);
  }, 120_000);

  it("finds the queued pass through the safety check when every callback is lost", async () => {
    const f = await review({ queued: true });
    const repair = must(f.repair, "repair pass");
    const completer = await env.session("completion");
    background.dropped = [];
    await complete(completer, f);
    expect(background.dropped).toEqual(
      expect.arrayContaining(["scheduler wakeups", "queued validation promotion"]),
    );
    background.dropped = null;
    expect((await passStatus(repair.id))?.status).toBe("queued");
    // The queued pass is the only work left on the runtime.
    await seed.query("DELETE FROM task_effects WHERE runtime_id = $1 OR agent_id = $2", [
      f.a.runtimeId,
      String(f.reviewer.id),
    ]);
    await seed.query("DELETE FROM pending_agent_inputs WHERE target_agent_id = $1", [
      f.reviewer.id,
    ]);
    await seed.db
      .update(agents)
      .set({ state: "unknown", pid: null, strandedRepairAt: null })
      .where(eq(agents.id, f.reviewer.id));
    expect(await wokenRuntimes(f)).toEqual([]);

    await seed.query("UPDATE runtimes SET safety_check_at = now() + interval '1 day'");
    await seed.query("UPDATE runtimes SET safety_check_at = now() WHERE id = $1", [f.a.runtimeId]);
    const unregister = registerSchedulerDueWorkJobs(seed.db);
    try {
      await runDueWorkJobBatch(seed.db, "runtime-safety-check", { limit: 1 });
    } finally {
      unregister();
    }
    expect(await wokenRuntimes(f)).toEqual([f.a.runtimeId]);
    const [wakeup] = await claimDueWakeups(seed.db, { localSessions: [f.a], limit: 1 });
    await runRuntimePass(must(wakeup, "safety wakeup"), { db: seed.db });
    await flushBackgroundWork();
    expect((await passStatus(repair.id))?.status).toBe("running");
    expect(await assignmentInputs(repair.id)).toBe(1);
  }, 120_000);

  it("keeps the completion when the first promotion fails, and the sweep starts the pass once", async () => {
    const f = await review({ queued: true });
    const repair = must(f.repair, "repair pass");
    const completer = await env.session("completion");
    const suffix = ulid().toLowerCase();
    await seed.query(`
      CREATE FUNCTION refuse_promotion_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${repair.id}' AND NEW.status = 'running' THEN
          RAISE EXCEPTION 'promotion refused';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_promotion_${suffix} BEFORE UPDATE ON validations
        FOR EACH ROW EXECUTE FUNCTION refuse_promotion_${suffix}();
    `);
    try {
      await complete(completer, f);
      await flushBackgroundWork();
    } finally {
      await seed.query(`DROP TRIGGER refuse_promotion_${suffix} ON validations`);
      await seed.query(`DROP FUNCTION refuse_promotion_${suffix}()`);
    }
    await expectCompleted(f);
    expect((await passStatus(repair.id))?.status).toBe("queued");
    for (let sweep = 0; sweep < 2; sweep += 1) {
      await sweepDeferredValidationAdmissions(seed.db, { runtimeId: f.a.runtimeId });
      expect((await passStatus(repair.id))?.status).toBe("running");
      expect(await assignmentInputs(repair.id)).toBe(1);
    }
    expect(await completedEvents(f.child.taskId)).toBe(1);
  }, 120_000);
});
