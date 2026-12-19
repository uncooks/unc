import type { AppDb } from "@/server/db/client";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { flushBackgroundWork } from "@/server/engine/background";
import { startCoordinatorPush } from "@/server/engine/git-push-requests";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { invalidateChangedFrozenResultInputs } from "@/server/engine/results/invalidation";
import { pauseTaskExecution, resumeTaskExecution } from "@/server/engine/task-pause";
import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { taskActionsContext } from "../helpers/action-envelope";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { createTaskQuiescenceJob } from "@/server/engine/task-quiescence-job";
import { handleTaskQuiescence } from "@/server/engine/review";
import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { claimDueRows, executeDueWorkItem } from "@/server/scheduler/due-work";
import { quiescenceColumns } from "@/server/scheduler/due-work-columns";
import { seedIdleDreamTask, appendDreamLifecycle } from "../helpers/idle-dream-wake";
import { seedDreamReview } from "../helpers/dream-review";
import { updateTaskPolicy } from "../helpers/fixtures";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  gitPushRequests,
  resultAttempts,
  artifacts,
  events,
  pendingAgentInputs,
  plans,
  projects,
  taskFollowupCycleOwners,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { maybeFireWorkerWorkUnintegratedNudge } from "@/server/engine/quiescence-nudges";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { resolveTaskState } from "@/server/task-state/resolve";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import {
  createPostgresTestEnv,
  barrier,
  gateBeforeCommit,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, { runtimeHasCapability: vi.fn(() => true) });
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
        return acceptRuntimeCommand(...args);
      },
    ),
  };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";

async function toggleRunDevServer(
  db: AppDb,
  f: { userId: string; accountId: string; projectId: string; taskId: string },
  runDevServer: boolean,
): Promise<void> {
  await taskOrchestrationRouter
    .createCaller(taskActionsContext(db, f.userId, f.accountId))
    .setRunDevServer({ projectId: f.projectId, taskId: f.taskId, runDevServer });
}

interface ExplainRow {
  "QUERY PLAN": Record<string, string>[];
  [key: string]: Record<string, string>[];
}

describePostgres("quiescence nudge receipts under contention", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  const firstQueries: string[] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "nudge_receipts", schema: { kind: "app" } });
    seed = await env.session("seed");
    first = await env.session("first nudge", { onQuery: (query) => firstQueries.push(query) });
    second = await env.session("second nudge");
  }, 180_000);

  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
    firstQueries.length = 0;
  });

  it.each(["before_run", "after_preflight", "before_completion"] as const)(
    "paused quiescence keeps its due owner uncharged30s; pause at %s",
    async (stage) => {
      const afterPreflight = stage === "after_preflight";
      const f = await seedIdleDreamTask(seed.db, { withWorker: false });
      await updateTaskPolicy(seed.db, f.taskId, { kind: "collab" });
      await seed.db.transaction((tx) => armTaskQuiescence(tx, f.taskId));
      const now = new Date(Date.now() + 1000);
      const entered = barrier();
      const release = barrier();
      let evaluations = 0;
      const job = createTaskQuiescenceJob(first.db, {
        run: async (db, taskId) => {
          evaluations++;
          if (afterPreflight && evaluations === 1) {
            entered.release();
            await release.wait;
          }
          await handleTaskQuiescence(db, taskId, { propagateErrors: true });
        },
      });
      const [row] = await claimDueRows(first.db, {
        ...quiescenceColumns,
        limit: 1,
        now,
        leaseMs: 300_000,
        extraPredicate: eq(tasks.id, f.taskId),
      });
      if (!row) throw new Error("missing leased quiescence owner");
      let running: ReturnType<typeof executeDueWorkItem> | undefined;
      let drained: Promise<object> | undefined;
      if (afterPreflight) {
        running = executeDueWorkItem(job, { row, now });
        drained = Promise.allSettled([running]);
        try {
          await Promise.race([
            entered.wait,
            running.then(() => {
              throw new Error("quiescence did not reach preflight barrier");
            }),
          ]);
          await pauseTaskExecution(second.db, {
            taskId: f.taskId,
            userId: f.userId,
            commandId: ulid(),
          });
        } finally {
          release.release();
          await drained;
        }
        await running;
      } else if (stage === "before_completion") {
        const outcome = await job.run({ row, now });
        const gate = gateBeforeCommit(second);
        const pause = pauseTaskExecution(gate.db, {
          taskId: f.taskId,
          userId: f.userId,
          commandId: ulid(),
        });
        const pauseDrained = Promise.allSettled([pause]);
        let completing: ReturnType<typeof job.complete> | undefined;
        let completionDrained: Promise<object> | undefined;
        try {
          await gate.entered;
          completing = job.complete({ row, now }, outcome);
          completionDrained = Promise.allSettled([completing]);
          expect(await env.waitUntilBlocked(first, { operation: completing })).toContain(
            second.pid,
          );
        } finally {
          gate.release();
          await pauseDrained;
          await completionDrained;
        }
        await pause;
        await completing;
      } else {
        await pauseTaskExecution(second.db, {
          taskId: f.taskId,
          userId: f.userId,
          commandId: ulid(),
        });
        await executeDueWorkItem(job, { row, now });
      }
      const [deferred] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      expect(deferred).toMatchObject({
        quiescenceDueAt: new Date(now.getTime() + 30_000),
        quiescenceClaimToken: null,
        quiescenceClaimUntil: null,
        quiescenceRetryAttempts: 0,
        quiescenceRetryNotBefore: null,
        quiescenceRetryFirstFailedAt: null,
      });
      const claim = (at: Date) =>
        claimDueRows(first.db, {
          ...quiescenceColumns,
          limit: 1,
          now: at,
          leaseMs: 300_000,
          extraPredicate: eq(tasks.id, f.taskId),
        });
      expect(await claim(new Date(now.getTime() + 29_999))).toEqual([]);
      await resumeTaskExecution(second.db, {
        taskId: f.taskId,
        userId: f.userId,
        commandId: ulid(),
      });
      const [resumed] = await claim(new Date(now.getTime() + 30_000));
      if (!resumed) throw new Error("retained quiescence owner not due after resume");
      await executeDueWorkItem(job, { row: resumed, now: new Date(now.getTime() + 30_000) });
      expect(evaluations).toBe(stage === "before_run" ? 1 : 2);
      const [settled] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      expect(settled).toMatchObject({
        quiescenceDueAt: null,
        quiescenceClaimToken: null,
        quiescenceRetryAttempts: 0,
      });
    },
  );

  it("pause at the final nudge receipt refuses the toggle's run-dev-server reminder", async () => {
    const f = await seedDreamReview(seed.db);
    await appendDreamLifecycle(seed.db, f.coordinator.id, {
      type: "AgentLifecycleStateChanged",
      agentId: f.coordinator.id,
      runtimeId: f.runtimeId,
      executionGeneration: f.coordinator.executionGeneration,
      spawnIncarnationId: f.coordinator.turnIncarnationId ?? "",
      turnEpoch: f.coordinator.turnEpoch,
      state: "idle",
      runtimeObservedAt: new Date().toISOString(),
    });
    const gate = gateBeforeCommit(second);
    const pause = pauseTaskExecution(gate.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: ulid(),
    });
    const pauseDrained = Promise.allSettled([pause]);
    let toggling: Promise<void> | undefined;
    let drained: Promise<object> | undefined;
    try {
      await gate.entered;
      toggling = toggleRunDevServer(first.db, f, true);
      drained = Promise.allSettled([toggling]);
      expect(await env.waitUntilBlocked(first, { operation: toggling })).toContain(second.pid);
    } finally {
      gate.release();
      await pauseDrained;
      await drained;
    }
    await pause;
    await toggling;
    const [task] = await seed.db
      .select({ runDevServer: tasks.runDevServer })
      .from(tasks)
      .where(eq(tasks.id, f.taskId));
    expect(task).toEqual({ runDevServer: true });
    expect(
      await seed.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "SystemInput"))),
    ).toEqual([]);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toEqual([]);
    await expect(resolveTaskState(seed.db, f.taskId)).resolves.toMatchObject({
      phase: "assess",
      assessMode: "deliverable",
    });
  });

  it("refuses the preview nudge when preview is disabled while the review notification waits on the task lock", async () => {
    const f = await seedDreamReview(seed.db);
    await seed.db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, f.taskId));
    // Local CI status needs no provider inventory on a repository-less project.
    await seed.db
      .update(projects)
      .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
      .where(eq(projects.id, f.projectId));
    const state = await resolveTaskState(seed.db, f.taskId);
    if (!state) throw new Error("missing review state");
    const now = new Date(state.phaseChangedAt.getTime() + REVIEW_RELEASE_GRACE_MS + 1);
    const gate = gateBeforeCommit(second);
    const disabling = gate.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.taskId))
        .for(TASK_ROW_LOCK);
      await tx.update(tasks).set({ runDevServer: false }).where(eq(tasks.id, f.taskId));
    });
    const disableDrained = Promise.allSettled([disabling]);
    let notifying: Promise<boolean> | undefined;
    let notifyDrained: Promise<PromiseSettledResult<boolean>[]> | undefined;
    try {
      await gate.entered;
      notifying = maybeNotifyTaskReview(first.db, f.taskId, now);
      notifyDrained = Promise.allSettled([notifying]);
      expect(await env.waitUntilBlocked(first, { operation: notifying })).toContain(second.pid);
    } finally {
      gate.release();
      await disableDrained;
      await notifyDrained;
    }
    await disabling;
    expect(await notifying).toBe(true);
    expect(
      await seed.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "SystemInput"))),
    ).toEqual([]);
    expect(
      await seed.db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toEqual([]);
    expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
  });

  it("the final auto-push owner refuses pause without spending dirty work; resume reevaluates it", async () => {
    const f = await seedDreamReview(seed.db);
    await updateTaskPolicy(seed.db, f.taskId, { kind: "goal", requirePlanApproval: false });
    await seed.db.update(tasks).set({ dirty: true }).where(eq(tasks.id, f.taskId));
    const gate = gateBeforeCommit(second);
    const pause = pauseTaskExecution(gate.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: ulid(),
    });
    const pauseDrained = Promise.allSettled([pause]);
    let pushing: ReturnType<typeof startCoordinatorPush> | undefined;
    let drained: Promise<object> | undefined;
    try {
      await gate.entered;
      pushing = startCoordinatorPush(first.db, { taskId: f.taskId, origin: "auto" });
      drained = Promise.allSettled([pushing]);
      expect(await env.waitUntilBlocked(first, { operation: pushing })).toContain(second.pid);
    } finally {
      gate.release();
      await pauseDrained;
      await drained;
    }
    await pause;
    await expect(pushing).resolves.toEqual({ started: false, reason: "task-paused" });
    expect((await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId)))[0]?.dirty).toBe(true);
    expect(
      await seed.db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, f.taskId)),
    ).toEqual([]);
    await resumeTaskExecution(second.db, { taskId: f.taskId, userId: f.userId, commandId: ulid() });
    await expect(
      startCoordinatorPush(first.db, { taskId: f.taskId, origin: "auto" }),
    ).resolves.toMatchObject({ started: true });
    expect(
      await seed.db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, f.taskId)),
    ).toHaveLength(1);
  });

  it("the final automatic Result invalidation fence defers while producer evidence stays authoritative", async () => {
    const f = await seedIdleDreamTask(seed.db, { withWorker: false });
    await updateTaskPolicy(seed.db, f.taskId, {
      kind: "goal",
      requirePlanApproval: false,
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    await seed.db.transaction(async (tx) => {
      const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
      if (!state?.lastLifecycleEventId) throw new Error("missing executing goal lifecycle");
      const assessed = await appendAndProjectTaskLifecycle(tx, {
        taskId: f.taskId,
        previousLifecycleEventId: state.lastLifecycleEventId,
        dedupeKey: `goal-assessment:${f.taskId}`,
        source: "system",
        payload: { type: "TaskAssessmentStarted", cycle: state.cycle, resultId: null },
      });
      expect(assessed.applied).toBe(true);
    });
    const submitted = await commitResultSubmission(seed.db, {
      taskId: f.taskId,
      projectId: f.projectId,
      coordinatorAgentId: f.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Freeze before child evidence", include: [] },
      repository: null,
    });
    // A direct child created after the freeze is the producer evidence.
    const child = await scaffoldTask(seed.db, {
      accountId: f.accountId,
      userId: f.userId,
      withWorker: false,
      coordinatorState: "unknown",
      taskStatus: "running",
      taskNumber: 2,
      taskSlug: `frozen-child-${ulid().slice(-16)}`,
    });
    await updateTaskPolicy(seed.db, child.taskId, {
      projectId: f.projectId,
      relatedTaskId: f.taskId,
      goalTaskId: f.taskId,
    });
    const gate = gateBeforeCommit(second);
    const pause = pauseTaskExecution(gate.db, {
      taskId: f.taskId,
      userId: f.userId,
      commandId: ulid(),
    });
    const pauseDrained = Promise.allSettled([pause]);
    let invalidating: ReturnType<typeof invalidateChangedFrozenResultInputs> | undefined;
    let drained: Promise<object> | undefined;
    try {
      await gate.entered;
      invalidating = invalidateChangedFrozenResultInputs(first.db, {
        taskId: f.taskId,
        attemptId: submitted.attemptId,
        automaticQuiescence: true,
      });
      drained = Promise.allSettled([invalidating]);
      expect(await env.waitUntilBlocked(first, { operation: invalidating })).toContain(second.pid);
    } finally {
      gate.release();
      await pauseDrained;
      await drained;
    }
    await pause;
    expect(await invalidating).toBe(false);
    expect(
      (
        await seed.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId))
      )[0]?.state,
    ).toBe("submitted");
    await expect(
      invalidateChangedFrozenResultInputs(first.db, {
        taskId: f.taskId,
        attemptId: submitted.attemptId,
      }),
    ).resolves.toBe(true);
    expect(
      (
        await seed.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId))
      )[0]?.state,
    ).toBe("invalidated");
    expect(
      (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)))[0]?.pausedAt,
    ).not.toBeNull();
  });

  async function waitForPgSleep(session: PostgresSession): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const rows = await env.readCommitted<{ wait_event: string | null }>(
        "SELECT wait_event FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()",
        [session.applicationName],
      );
      if (rows[0]?.wait_event === "PgSleep") return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`session ${session.name} did not enter the receipt trigger`);
  }

  it("blocks on the unique episode receipt and delivers once", async () => {
    const s = await scaffoldTask(seed.db, {
      taskStatus: "running",
      coordinatorState: "idle",
      workerState: "idle",
      taskSlug: `nudge-${ulid().slice(0, 20)}`,
    });
    if (!s.worker) throw new Error("expected worker");
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        state: "idle",
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
      })
      .where(eq(agents.id, s.coordinator.id));
    const [coordinator] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, s.coordinator.id))
      .limit(1);
    if (!coordinator) throw new Error("coordinator missing");
    // The nudge requires the runtime's own idle report for the coordinator.
    await seed.db.insert(events).values({
      id: ulid(),
      taskId: s.taskId,
      agentId: coordinator.id,
      eventType: "AgentStateChanged",
      source: "runtime",
      payload: {
        type: "AgentStateChanged",
        agentId: String(coordinator.id),
        state: { newState: "idle" },
      },
    });

    const state = await resolveTaskState(seed.db, s.taskId);
    if (!state) throw new Error("task state missing");
    const followup = await seed.db.transaction(async (tx) => {
      const [projected] = await tx
        .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId))
        .limit(1);
      if (!projected?.lastLifecycleEventId) throw new Error("task lifecycle pointer missing");
      const closed = await appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:postgres-nudge-close:${s.taskId}`,
        previousLifecycleEventId: projected.lastLifecycleEventId,
        source: "user",
        payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
      });
      const reopened = await appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:postgres-nudge-reopen:${s.taskId}`,
        previousLifecycleEventId: closed.event.id,
        source: "user",
        payload: { type: "TaskReopened", previousCycle: state.cycle, cycle: state.cycle + 1 },
      });
      await tx.insert(taskFollowupCycleOwners).values({
        taskId: s.taskId,
        cycle: state.cycle + 1,
        agentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
        branchName: coordinator.branchName,
        closedEventId: closed.event.id,
        reopenedEventId: reopened.event.id,
      });
      return { closedEventId: closed.event.id, reopenedEventId: reopened.event.id };
    });
    // Committed in the follow-up cycle: only that cycle's worker work is unintegrated.
    await seed.db.insert(artifacts).values({
      seq: 1,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "unintegrated",
      refData: { sha: "a".repeat(40), branch: "worker", message: "unintegrated" },
    });

    await seed.query(`
      CREATE FUNCTION slow_nudge_receipt() RETURNS trigger AS $$
      BEGIN
        IF NEW.dedupe_key LIKE 'nudge:worker_work_unintegrated_nudge:%' THEN
          PERFORM pg_sleep(2);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER slow_nudge_receipt
      AFTER INSERT ON events
      FOR EACH ROW EXECUTE FUNCTION slow_nudge_receipt();
    `);

    const firstPass = maybeFireWorkerWorkUnintegratedNudge(first.db, s.taskId, coordinator);
    await waitForPgSleep(first);
    const secondPass = maybeFireWorkerWorkUnintegratedNudge(second.db, s.taskId, coordinator);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);

    const results = await Promise.all([firstPass, secondPass]);
    expect(results.filter(Boolean)).toHaveLength(1);
    // The winning pass delivers its reserved input after commit; nothing is left to drain.
    expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
    await expect(dispatchPendingInputsForAgent(first.db, coordinator.id)).resolves.toBe("empty");
    expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
    const receipts = await env.readCommitted<{ n: string }>(
      `SELECT count(*)::text AS n FROM events
        WHERE task_id = $1
          AND event_type = 'SystemInput'
          AND payload->>'kind' = 'worker_work_unintegrated_nudge'`,
      [s.taskId],
    );
    expect(Number(receipts[0]?.n ?? "0")).toBe(1);

    const anchorQuery = firstQueries.find(
      (query) =>
        query.includes('from "events"') &&
        query.includes('"events"."event_type" =') &&
        query.includes('"events"."id" ='),
    );
    expect(anchorQuery).toContain('"events"."id" =');
    expect(anchorQuery).not.toContain('"events"."payload" ->');
    expect(anchorQuery).not.toContain('"events"."payload"->');
    expect(anchorQuery?.toLowerCase()).not.toContain("order by");
    expect(firstQueries.join("\n")).not.toContain('"task_transitions"');
    expect(firstQueries.join("\n")).not.toContain("pg_advisory_xact_lock");

    // A lifecycle chain with only a handful of events makes a task-prefix scan
    // as cheap as a unique-id lookup. Exercise the point probe against a long
    // same-task history, without changing the projection for the next transition.
    let previousId = followup.reopenedEventId;
    const history = Array.from({ length: 512 }, () => {
      const event = { id: ulid(), previous_id: previousId };
      previousId = event.id;
      return event;
    });
    await first.query("BEGIN");
    try {
      await first.query(
        `INSERT INTO events (id, task_id, event_type, source, payload,
          lifecycle_subject_kind, lifecycle_task_id, previous_lifecycle_event_id)
        SELECT id, $1, 'TaskReopened', 'system', '{"type":"TaskReopened"}'::jsonb,
          'task', $1, previous_id
        FROM jsonb_to_recordset($2::jsonb) AS history(id text, previous_id text)`,
        [s.taskId, JSON.stringify(history)],
      );
      await first.query("ANALYZE events");
      await first.query("SET LOCAL enable_seqscan = off");
      const eventPlan = await first.query<ExplainRow>(
        `EXPLAIN (FORMAT JSON)
         SELECT id FROM events
          WHERE id = $2 AND lifecycle_subject_kind = 'task'
            AND lifecycle_task_id = $1 AND event_type = 'TaskReopened'`,
        [s.taskId, followup.reopenedEventId],
      );
      const ownerPlan = await first.query<ExplainRow>(
        `EXPLAIN (FORMAT JSON)
         SELECT cycle FROM task_followup_cycle_owners WHERE task_id = $1 AND cycle = $2`,
        [s.taskId, state.cycle + 1],
      );
      expect(JSON.stringify(eventPlan)).toMatch(/events_(pkey|lifecycle_kind_task_event_uidx)/);
      expect(JSON.stringify(ownerPlan)).toContain("task_followup_cycle_owners_pkey");
    } finally {
      await first.query("ROLLBACK");
      await first.query("ANALYZE events");
    }

    const cycleTwoState = await resolveTaskState(seed.db, s.taskId);
    const [cycleTwoProjection] = await seed.db
      .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId))
      .limit(1);
    if (!cycleTwoState || !cycleTwoProjection?.lastLifecycleEventId) {
      throw new Error("cycle two lifecycle pointer missing");
    }
    await seed.db.transaction(async (tx) => {
      const closed = await appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:postgres-nudge-close-two:${s.taskId}`,
        previousLifecycleEventId: cycleTwoProjection.lastLifecycleEventId,
        source: "user",
        payload: { type: "TaskCompleted", cycle: cycleTwoState.cycle, cause: "user" },
      });
      const reopened = await appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:postgres-nudge-reopen-two:${s.taskId}`,
        previousLifecycleEventId: closed.event.id,
        source: "user",
        payload: {
          type: "TaskReopened",
          previousCycle: cycleTwoState.cycle,
          cycle: cycleTwoState.cycle + 1,
        },
      });
      await tx.insert(taskFollowupCycleOwners).values({
        taskId: s.taskId,
        cycle: cycleTwoState.cycle + 1,
        agentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
        branchName: coordinator.branchName,
        closedEventId: closed.event.id,
        reopenedEventId: reopened.event.id,
      });
    });

    await seed.db.insert(artifacts).values({
      seq: 2,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "cycle three",
      refData: { sha: "b".repeat(40), branch: "worker", message: "cycle three" },
    });

    const thirdPass = maybeFireWorkerWorkUnintegratedNudge(first.db, s.taskId, coordinator);
    await waitForPgSleep(first);
    const fourthPass = maybeFireWorkerWorkUnintegratedNudge(second.db, s.taskId, coordinator);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect((await Promise.all([thirdPass, fourthPass])).filter(Boolean)).toHaveLength(1);
    await expect(dispatchPendingInputsForAgent(first.db, coordinator.id)).resolves.toBe("empty");
    expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(2);
    const rearmedReceipts = await env.readCommitted<{ n: string }>(
      `SELECT count(*)::text AS n FROM events
        WHERE task_id = $1
          AND event_type = 'SystemInput'
          AND payload->>'kind' = 'worker_work_unintegrated_nudge'`,
      [s.taskId],
    );
    expect(Number(rearmedReceipts[0]?.n ?? "0")).toBe(2);
  }, 30_000);

  async function seedOwnedIntegration() {
    const s = await scaffoldTask(seed.db, { coordinatorState: "idle", workerState: "idle" });
    if (!s.worker) throw new Error("missing worker");
    await updateTaskPolicy(seed.db, s.taskId, { kind: "collab" });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    const [coordinator] = await seed.db
      .update(agents)
      .set({
        runtimeId,
        state: "idle",
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
      })
      .where(eq(agents.id, s.coordinator.id))
      .returning();
    if (!coordinator) throw new Error("missing coordinator");
    const planId = ulid();
    await seed.db.transaction((tx) => ensureTaskPlanCycleClaimTx(tx, s.taskId, 1, new Date()));
    await seed.db.insert(plans).values({
      id: planId,
      taskId: s.taskId,
      cycle: 1,
      revision: 1,
      isCurrent: true,
      content: "Review worker changes",
      approvalStatus: "approved",
    });
    await seed.db.insert(events).values({
      id: ulid(),
      taskId: s.taskId,
      agentId: coordinator.id,
      eventType: "AgentStateChanged",
      source: "runtime",
      payload: {
        type: "AgentStateChanged",
        agentId: String(coordinator.id),
        state: { newState: "idle" },
      },
    });
    await seed.db.insert(artifacts).values({
      seq: 3,
      id: ulid(),
      taskId: s.taskId,
      agentId: s.worker.id,
      type: "commit",
      title: "Unintegrated worker work",
      refData: { sha: "c".repeat(40), branch: "worker" },
    });
    return { taskId: s.taskId, coordinator, planId };
  }

  it.each(["park", "receipt"] as const)(
    "serializes conversation review reminder admission when %s wins the task lock",
    async (winner) => {
      const { taskId, coordinator } = await seedOwnedIntegration();
      const anchor = new Date("2026-09-05T15:00:00Z");
      await seed.db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, taskId));
      // The park stops the task's whole live set, as the sweep loads it.
      const liveAgents = await seed.db
        .select()
        .from(agents)
        .where(eq(agents.taskId, taskId))
        .orderBy(agents.id);
      const gate = gateBeforeCommit(first);
      const park = (db: AppDb) =>
        applyDormancyPark(db, {
          taskId,
          anchor,
          now: new Date("2026-09-05T15:01:00Z"),
          agents: liveAgents,
        });
      const nudge = (db: AppDb) =>
        maybeFireWorkerWorkUnintegratedNudge(db, taskId, coordinator, { retainedReview: true });

      const firstResult = winner === "park" ? park(gate.db) : nudge(gate.db);
      await gate.entered;
      const secondResult = winner === "park" ? nudge(second.db) : park(second.db);
      try {
        expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      } finally {
        gate.release();
      }
      if (winner === "park") {
        await expect(firstResult).resolves.toMatchObject({ parked: true });
        await expect(secondResult).resolves.toBe(false);
        expect(await resolveTaskState(seed.db, taskId)).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
      } else {
        await expect(firstResult).resolves.toBe(true);
        await expect(secondResult).resolves.toMatchObject({ parked: false });
      }
      const [counts] = await env.readCommitted<{ receipts: string; wakes: string }>(
        `SELECT
           (SELECT count(*) FROM events WHERE task_id=$1 AND payload->>'kind' = 'worker_work_unintegrated_nudge')::text AS receipts,
           (SELECT count(*) FROM task_effects WHERE task_id=$1 AND effect_kind='runtime_wake')::text AS wakes`,
        [taskId],
      );
      expect(counts).toEqual({ receipts: winner === "park" ? "0" : "1", wakes: "0" });
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter((call) => call[1].type === "SendInput"),
      ).toHaveLength(winner === "park" ? 0 : 1);
    },
    30_000,
  );

  it("drops a Plan reminder retired between receipt commit and direct dispatch", async () => {
    const { taskId, coordinator, planId } = await seedOwnedIntegration();
    const entered = barrier();
    const released = barrier();
    const db = new Proxy(first.db, {
      get(source, property, receiver): PostgresSession["db"][keyof PostgresSession["db"]] {
        if (property !== "transaction")
          return Reflect.get(
            source,
            property,
            receiver,
          ) as PostgresSession["db"][keyof PostgresSession["db"]];
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
          const result = await source.transaction((tx) => body(tx as never));
          if (result && typeof result === "object" && "pendingInputId" in result) {
            entered.release();
            await released.wait;
          }
          return result;
        };
      },
    });
    const pending = maybeFireWorkerWorkUnintegratedNudge(db, taskId, coordinator, {
      retainedReview: true,
    });
    await entered.wait;
    try {
      await seed.db.update(plans).set({ isCurrent: false }).where(eq(plans.id, planId));
    } finally {
      released.release();
    }
    await expect(pending).resolves.toBe(true);
    expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    expect(
      await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
    ).toHaveLength(0);
  }, 30_000);

  it("serializes dormant review parking before the toggle's nudge and queues it for the wake", async () => {
    const s = await scaffoldTask(seed.db, {
      taskStatus: "running",
      withWorker: false,
      coordinatorState: "idle",
      taskSlug: `dormant-nudge-${ulid().slice(0, 12)}`,
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        state: "idle",
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
      })
      .where(eq(agents.id, s.coordinator.id));
    const result = await seedSubmittedResult(
      seed.db,
      s.taskId,
      "ready for dormant PostgreSQL review",
    );
    const [reviewProjection] = await seed.db
      .select({ head: taskStates.lastLifecycleEventId, cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, s.taskId));
    if (!reviewProjection?.head) throw new Error("review lifecycle head missing");
    await seed.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        dedupeKey: `test:postgres-dormant-review-anchor:${s.taskId}`,
        previousLifecycleEventId: reviewProjection.head,
        source: "runtime",
        payload: {
          type: "TaskAssessmentStarted",
          cycle: reviewProjection.cycle,
          resultId: result.resultId,
        },
      }),
    );
    const anchor = new Date("2026-09-05T15:00:00Z");
    await seed.db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
    const [coordinator] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, s.coordinator.id));
    if (!coordinator) throw new Error("dormant review coordinator missing");

    await seed.query(`
      CREATE FUNCTION slow_dormant_review_park() RETURNS trigger AS $$
      BEGIN
        IF NEW.event_type = 'TaskBecameDormant' THEN
          PERFORM pg_sleep(2);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER slow_dormant_review_park
      AFTER INSERT ON events
      FOR EACH ROW EXECUTE FUNCTION slow_dormant_review_park();
    `);

    const parking = applyDormancyPark(first.db, {
      taskId: s.taskId,
      now: new Date("2026-09-05T15:01:00Z"),
      anchor,
      agents: [coordinator],
    });
    await waitForPgSleep(first);
    const toggling = toggleRunDevServer(second.db, s, true);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);

    await expect(parking).resolves.toMatchObject({ parked: true });
    await toggling;
    await expect(resolveTaskState(seed.db, s.taskId)).resolves.toMatchObject({
      phase: "assess",
      assessMode: "dormant",
    });
    expect(
      await seed.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput"))),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            eq(pendingAgentInputs.kind, "run_dev_server_nudge"),
          ),
        ),
    ).toEqual([
      expect.objectContaining({ targetAgentId: coordinator.id, sentSpawnIncarnationId: null }),
    ]);
    const sendInputCalls = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter((call) => call[1].type === "SendInput");
    expect(sendInputCalls).toHaveLength(0);
  }, 30_000);
});
