import { mockFixtureGitStart } from "../helpers/verified-git-execution";
import { fixtureCodePin } from "../helpers/fixtures";
import { formatSettledOperation } from "../helpers/assert";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { writeFile } from "node:fs/promises";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { formatTaskRef } from "@/lib/unc-ref";
import {
  agents,
  events,
  pendingAgentInputs,
  plans,
  runtimes,
  taskAgentResumeOwners,
  taskAgentPauseScopes,
  resultAttempts,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  pauseTaskExecution,
  resumeTaskExecution,
  reconcileAdmittedTaskResumeOwner,
  settleTaskResumeLaunchInTransaction,
} from "@/server/engine/task-pause";
import {
  mcpCreateGoalChild,
  mcpCancelGoalChild,
  mcpPromoteTaskToBacklog,
} from "@/server/engine/goal-tools";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import { resolveCoordinatorStartConfig } from "@/server/engine/coordinator-start-config";
import {
  readScheduledDispatchConfigurations,
  spawnCoordinatorAndDeliverTask,
} from "@/server/engine/scheduled-dispatch";
import * as terminalTransition from "@/server/engine/close-transition";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { recordPlanApproval, releaseApprovedPlan } from "@/server/engine/plan";
import {
  appendAndProjectTaskLifecycle,
  verifyTaskLifecycleProjection,
  appendAndProjectAgentLifecycle,
} from "@/server/lifecycle/projector";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import {
  lockRuntimeCapacity,
  reserveRuntimeSlotsAllOrNothing,
  runtimeSlotUsageSql,
} from "@/server/task-state/runtime-capacity";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { settleTaskPauseStopEvidence } from "@/server/runtime/task-pause";
import { newWireCommandId } from "@/server/runtime/command-id";
import {
  withRuntimeMcpMemoryMutationFence,
  withRuntimeMcpMutationFence,
} from "@/server/mcp/mutation-authority";
import {
  buildMcpSession,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { expectBoundedScans, planRoot, type ExplainRow } from "../helpers/postgres-plan";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  instrumentPostgresPool,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

// These tests exercise committed ownership, not an in-process effect sweeper.
vi.mock("@/server/task-state/effects/dispatcher", () => ({
  runEffectSweep: vi.fn(() =>
    Promise.resolve({
      claimed: 0,
      completed: 0,
      failed: 0,
      ambiguous: 0,
      notImplemented: 0,
      lostLease: 0,
    }),
  ),
  runSocketFreeEffects: vi.fn(),
}));

describePostgres("transactional task pause and resume", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  let competitor: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "task_pause", schema: { kind: "app" } });
    seed = await env.session("pause seed");
    actor = await env.session("pause command");
    competitor = await env.session("competing task command");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  async function fixture(options: { goal?: boolean; worker?: boolean; planning?: boolean } = {}) {
    const f = await scaffoldTask(seed.db, {
      freezeGitExecution: true,
      taskStatus: options.planning ? "planning" : "running",
      withWorker: options.worker ?? false,
      coordinatorState: "unknown",
      workerState: "unknown",
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: f.accountId,
    });
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
    if (options.goal)
      await updateTaskPolicy(seed.db, f.taskId, { kind: "goal", requirePlanApproval: false });
    for (const id of [f.coordinator.id, ...(f.worker ? [f.worker.id] : [])])
      await process(id, runtimeId);
    return { ...f, runtimeId };
  }
  async function process(id: number, runtimeId: string, started = true) {
    await seedAgentLifecycleProjection(seed.db, id);
    const [a] = await seed.db.select().from(agents).where(eq(agents.id, id));
    if (!a) throw new Error("missing fixture agent");
    const incarnation = crypto.randomUUID();
    const requested = await seed.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: a.taskId,
        agentId: id,
        previousLifecycleEventId: a.lastLifecycleEventId,
        dedupeKey: `request:${incarnation}`,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId: id,
          runtimeId,
          executionGeneration: a.executionGeneration + 1,
          spawnIncarnationId: incarnation,
        },
      }),
    );
    if (started)
      await seed.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: a.taskId,
          agentId: id,
          previousLifecycleEventId: requested.event.id,
          dedupeKey: `spawn:${incarnation}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: id,
            runtimeId,
            executionGeneration: a.executionGeneration + 1,
            spawnIncarnationId: incarnation,
            pid: 100 + id,
            turnEpoch: 0,
          },
        }),
      );
    return { requested, incarnation };
  }
  it.each([
    { count: 1, history: 0 },
    { count: 10, history: 0 },
    { count: 50, history: 0 },
    { count: 50, history: 20 },
  ])(
    "measures goal Pause/Resume count=$count history=$history under the runtime mutex",
    async ({ count, history }) => {
      const f = await fixture({ goal: true });
      await connectTestRuntime(seed.db, f.runtimeId);
      const taskIds = [f.taskId];
      const agentIds = [f.coordinator.id];
      for (let i = 0; i < count; i++) {
        const c = await child(f);
        taskIds.push(c.id);
        await seed.db.update(tasks).set({ runtimeId: f.runtimeId }).where(eq(tasks.id, c.id));
        const [a] = await seed.db
          .insert(agents)
          .values({
            taskId: c.id,
            roleId: f.coordinatorRoleId,
            wireName: "coordinator",
            worktreePath: "",
            branchName: "",
            state: "unknown",
            agentConfig: { type: "claude", model: "sonnet" },
          })
          .returning();
        if (!a) throw new Error("missing child coordinator");
        agentIds.push(a.id);
        await process(a.id, f.runtimeId);
      }
      for (const taskId of taskIds) {
        for (let n = 0; n < history; n++) {
          for (const paused of [true, false]) {
            const current = await state(taskId);
            if (!current) throw new Error("missing history owner");
            await seed.db.transaction((tx) =>
              appendAndProjectTaskLifecycle(tx, {
                taskId,
                previousLifecycleEventId: current.lastLifecycleEventId,
                dedupeKey: `history:${ulid()}`,
                source: "user",
                payload: {
                  type: paused ? "TaskExecutionPaused" : "TaskExecutionResumed",
                  cycle: current.cycle,
                  userId: f.userId,
                },
              }),
            );
          }
        }
      }
      const trace = instrumentPostgresPool(actor.db.$client);
      const reports = [];
      try {
        for (const paused of [true, false]) {
          trace.start();
          const result = await (paused ? pauseTaskExecution : resumeTaskExecution)(
            actor.db,
            command(f, `measure-${paused}`),
          );
          trace.stop();
          expect(result.affectedTaskIds.sort()).toEqual([...taskIds].sort());
          const queries = [...trace.queries];
          const gate = queries.find(
            (q) => q.sql.includes('from "runtime_authority_gates"') && q.sql.includes("for share"),
          );
          const commit = queries.find(
            (q) => q.kind === "commit" && q.transaction === gate?.transaction,
          );
          if (!gate?.completedAt || !commit?.completedAt)
            throw new Error("missing measured authority-lock transaction");
          const acquiredAt = gate.completedAt;
          const held = queries.filter(
            (q) =>
              q.transaction === gate.transaction &&
              q.issuedAt >= acquiredAt &&
              q.issuedAt <= commit.issuedAt,
          );
          const families = new Map<string, number>();
          for (const q of held) {
            const family = q.sql.replace(/\$\d+/g, "?");
            families.set(family, (families.get(family) ?? 0) + 1);
          }
          reports.push({
            count,
            history,
            paused,
            total: queries.length,
            mutexStatements: held.length,
            mutexMs: commit.completedAt - gate.completedAt,
            entityReadStatements: held.filter(
              (q) =>
                q.sql.includes('"tasks"."red_notified_at" from "tasks" inner join "task_states"') &&
                q.sql.includes('where "tasks"."id" in ('),
            ).length,
            ownerReadStatements: held.filter((q) => q.sql.includes("AS requested(task_id, cycle)"))
              .length,
            eventReadRows: held
              .filter((q) => /^select/i.test(q.sql) && q.sql.includes('from "events"'))
              .reduce((n, q) => n + (q.rowCount ?? 0), 0),
            families: [...families].sort((a, b) => b[1] - a[1]),
            queries,
          });
          const committed = await env.readCommitted<{ task_id: string; paused: boolean }>(
            "select task_id, paused_at is not null as paused from task_states where task_id = ANY($1::text[])",
            [`{${taskIds.join(",")}}`],
          );
          expect(committed).toHaveLength(count + 1);
          expect(committed.every((s) => s.paused === paused)).toBe(true);
          const resumeOwners = await seed.db
            .select()
            .from(taskAgentResumeOwners)
            .where(inArray(taskAgentResumeOwners.taskId, taskIds));
          expect(resumeOwners).toHaveLength(count + 1);
          expect(
            resumeOwners.every((owner) => owner.state === (paused ? "remembered" : "admitted")),
          ).toBe(true);
          for (const taskId of taskIds)
            await seed.db.transaction((tx) => verifyTaskLifecycleProjection(tx, taskId));

          if (paused) for (const agentId of agentIds) await proof(agentId);
        }
      } finally {
        trace.stop();
        trace.restore();
      }
      if (globalThis.process.env.UNC_PAUSE_MEASUREMENT_DIR) {
        await writeFile(
          `${globalThis.process.env.UNC_PAUSE_MEASUREMENT_DIR}/pause-${count}-${history}.json`,
          JSON.stringify(reports, null, 2),
        );
      }
      // Same-fixture real-PG measurements bound the complete call and held mutex separately.
      // Default-ceiling occupancy counts on this null-limit runtime: Pause's
      // post-release slot wake (+1, outside the mutex) and Resume's slot
      // reservation (+1, held).
      const budget =
        count === 1
          ? { pauseTotal: 78, pauseHeld: 57, resumeTotal: 73, resumeHeld: 57 }
          : count === 10
            ? { pauseTotal: 132, pauseHeld: 111, resumeTotal: 127, resumeHeld: 111 }
            : { pauseTotal: 372, pauseHeld: 351, resumeTotal: 367, resumeHeld: 351 };
      for (const report of reports) {
        expect(report.total).toBeLessThanOrEqual(
          report.paused ? budget.pauseTotal : budget.resumeTotal,
        );
        expect(report.mutexStatements).toBeLessThanOrEqual(
          report.paused ? budget.pauseHeld : budget.resumeHeld,
        );
        expect(report.entityReadStatements).toBe(report.paused ? 2 : 1);
        expect(report.ownerReadStatements).toBe(1);
        expect(report.eventReadRows).toBeLessThanOrEqual((count + 1) * (report.paused ? 2 : 1));
      }
      globalThis.process.stdout.write(
        `PAUSE_MEASUREMENT ${JSON.stringify(reports.map(({ queries: _q, families: _f, ...report }) => report))}\n`,
      );
    },
    180_000,
  );

  it("explains production discovery and transfer queries against unrelated active input inventory", async () => {
    const f = await fixture();
    await connectTestRuntime(seed.db, f.runtimeId);
    await seed.db.insert(taskEffects).values(
      Array.from({ length: 1001 }, (_, i) => ({
        id: ulid(),
        taskId: f.taskId,
        effectKind: "runtime_input" as const,
        target: `unrelated-${i}`,
        agentId: `unrelated-${i}`,
        runtimeId: f.runtimeId,
        executionGeneration: 1,
        originCycle: 1,
      })),
    );
    await seed.query("BEGIN");
    try {
      // Keep the plan warmed on the small table throughout the burst.
      await seed.query("LOCK TABLE task_retention_guards IN SHARE UPDATE EXCLUSIVE MODE");
      await seed.query("ANALYZE task_retention_guards");
      await seed.query("SET LOCAL plan_cache_mode = force_generic_plan");
      await seed.query("SELECT task_retention_invalidate(ARRAY[$1::text])", [f.taskId]);
      await seed.query(
        `INSERT INTO tasks (id, slug, project_id, number, workflow_id, title, content, execution_policy, created_by)
        SELECT 'pause-history-' || n, 'ph-' || n, $1, 1000 + n, $2, 'history', 'history', $3::jsonb, $4
        FROM generate_series(1, 50000) n`,
        [
          f.projectId,
          f.workflowId,
          JSON.stringify(withTaskExecutionPolicy({}).executionPolicy),
          f.userId,
        ],
      );
      const guard = planRoot(
        await seed.query<ExplainRow>(
          "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT task_retention_invalidate(ARRAY[$1::text])",
          [f.taskId],
        ),
      );
      expect(guard["Shared Hit Blocks"] + guard["Shared Read Blocks"]).toBeLessThan(128);
      await seed.query("COMMIT");
    } catch (error) {
      await seed.query("ROLLBACK");
      throw error;
    }
    await seed.query(`INSERT INTO events (id, task_id, event_type, source, payload, dedupe_key, lifecycle_subject_kind, lifecycle_task_id)
      SELECT lpad((20000000 + n)::text, 26, '0'), 'pause-history-' || n, 'TaskCreated', 'system',
      '{"type":"TaskCreated","cycle":1}'::jsonb, 'pause-perf-created', 'task', 'pause-history-' || n
      FROM generate_series(1, 50000) n`);
    await seed.query(
      `INSERT INTO task_states SELECT history.*
      FROM task_states base CROSS JOIN generate_series(1, 50000) n
      CROSS JOIN LATERAL jsonb_populate_record(NULL::task_states, to_jsonb(base) ||
        jsonb_build_object('task_id', 'pause-history-' || n, 'phase', 'setup',
          'last_lifecycle_event_id', lpad((20000000+n)::text,26,'0'))) history
      WHERE base.task_id=$1`,
      [f.taskId],
    );
    await seed.query("ANALYZE tasks");
    await seed.query("ANALYZE task_states");
    await seed.query("ANALYZE task_effects");
    const trace = instrumentPostgresPool(actor.db.$client, {
      captureParameters: (text) =>
        text.startsWith("select") && text.includes('from "task_effects"'),
    });
    try {
      trace.start();
      await pauseTaskExecution(actor.db, command(f, "explain-pause"));
      trace.stop();
      const discovery = trace.queries.find(
        (q) =>
          q.sql.includes('from "task_effects"') && q.sql.includes('"task_effects"."agent_id" in'),
      );
      if (!discovery) throw new Error("missing actual production discovery query");
      await proof(f.coordinator.id);
      await resumeTaskExecution(actor.db, command(f, "explain-resume"));
      const [owner] = await owners(f.taskId);
      if (!owner) throw new Error("missing admitted owner");
      trace.start();
      await reconcileAdmittedTaskResumeOwner(actor.db, owner.id);
      trace.stop();
      const transfer = trace.queries.find(
        (q) =>
          q.sql.includes('from "task_effects"') &&
          q.sql.includes('"task_effects"."agent_id" =') &&
          q.sql.includes('"task_effects"."dispatched_at" is null') &&
          q.sql.endsWith("for update"),
      );
      if (!transfer) throw new Error("missing actual production transfer query");
      const plans = [];
      for (const [kind, query] of [
        ["discovery", discovery],
        ["transfer", transfer],
      ] as const) {
        const plan = await seed.query<ExplainRow>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`,
          query.parameters,
        );
        plans.push({ kind, sql: query.sql, parameters: query.parameters, plan });
      }
      if (globalThis.process.env.UNC_PAUSE_MEASUREMENT_DIR)
        await writeFile(
          `${globalThis.process.env.UNC_PAUSE_MEASUREMENT_DIR}/input-plans.json`,
          JSON.stringify(plans, null, 2),
        );
      expect(plans).toHaveLength(2);
      for (const entry of plans) expectBoundedScans(planRoot(entry.plan), ["task_effects"], 8);
    } finally {
      trace.stop();
      trace.restore();
    }
  }, 180_000);

  it.each([true, false])(
    "whole-set paused=%s rollback preserves prior committed visibility and releases FIFO",
    async (paused) => {
      const f = await fixture({ goal: true });
      const selected = [f.taskId, (await child(f)).id, (await child(f)).id];
      if (!paused) {
        await pauseTaskExecution(actor.db, command(f, "atomic-setup"));
        await proof(f.coordinator.id);
      }
      const entered = barrier();
      const released = barrier();
      const forced = new Error("force whole pause command rollback");
      const rollbackDb = new Proxy(actor.db, {
        get(target, key, receiver) {
          if (key !== "transaction")
            return Reflect.get(target, key, receiver) as AppDb[keyof AppDb];
          return <T>(
            body: (tx: Parameters<Parameters<typeof actor.db.transaction>[0]>[0]) => Promise<T>,
          ) =>
            actor.db.transaction(async (tx) => {
              await body(tx);
              entered.release();
              await released.wait;
              throw forced;
            });
        },
      });
      const before = await seed.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, f.taskId));
      const request = command(f, "atomic-rollback");
      const operation = (paused ? pauseTaskExecution : resumeTaskExecution)(rollbackDb, request);
      const drained = Promise.allSettled([operation]);
      let admission: Promise<{ ok: boolean }> | undefined;
      let admissionDrained: Promise<PromiseSettledResult<{ ok: boolean }>[]> | undefined;
      try {
        await Promise.race([
          entered.wait,
          operation.then(() => {
            throw new Error("command missed rollback gate");
          }),
        ]);
        admission = competitor.db.transaction((tx) =>
          reserveRuntimeSlotsAllOrNothing(tx, [
            { runtimeId: f.runtimeId, agentIds: [f.coordinator.id] },
          ]),
        );
        admissionDrained = Promise.allSettled([admission]);
        expect(await env.waitUntilBlocked(competitor, { operation: admission })).toContain(
          actor.pid,
        );
        const visible = await env.readCommitted<{ task_id: string; paused: boolean }>(
          "select task_id, paused_at is not null as paused from task_states where task_id = ANY($1::text[])",
          [`{${selected.join(",")}}`],
        );
        expect(visible).toHaveLength(selected.length);
        expect(visible.every((s) => s.paused === !paused)).toBe(true);
      } finally {
        released.release();
        await drained;
        await admissionDrained;
      }
      expect((await drained)[0]).toMatchObject({ status: "rejected", reason: forced });
      expect(await admission).toMatchObject({ ok: true });
      expect(
        await seed.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.taskId, f.taskId)),
      ).toEqual(before);
      for (const taskId of selected) expect((await state(taskId))?.pausedAt === null).toBe(paused);
      expect(
        await seed.db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, f.taskId),
              eq(
                events.dedupeKey,
                `task-execution-${paused ? "pause" : "resume"}:${request.commandId}`,
              ),
            ),
          ),
      ).toEqual([]);
    },
  );

  async function awaitCommit(
    gate: ReturnType<typeof gateBeforeCommit>,
    operation: { then(onfulfilled: () => never): PromiseLike<never> },
  ) {
    await Promise.race([
      gate.entered,
      operation.then(() => {
        throw new Error("writer finished without commit barrier");
      }),
    ]);
  }
  function command(f: ScaffoldResult, label: string) {
    return { taskId: f.taskId, userId: f.userId, commandId: `${label}:${ulid()}` };
  }
  async function runtimeSession(f: ScaffoldResult) {
    const [a] = await seed.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!a) throw new Error("missing coordinator");
    const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
    if (!task) throw new Error("missing session task");
    return {
      ...buildMcpSession(f, "coordinator", {
        taskKind: task.kind,
        isGoalie: task.kind === "goal",
        scopeTaskId: f.taskId,
      }),
      agentRuntimeId: a.runtimeId,
      executionGeneration: a.executionGeneration,
    };
  }
  let childNumber = 100;
  async function child(f: ScaffoldResult, parent = f.taskId, setup = false) {
    const id = ulid();
    const number = childNumber++;
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id,
        projectId: f.projectId,
        ...(await fixtureCodePin(seed.db, f.projectId)),
        number,
        slug: `c-${id}`,
        title: "Child",
        content: "Assignment",
        workflowId: f.workflowId,
        goalTaskId: f.taskId,
        parentTaskId: f.taskId,
        relatedTaskId: parent,
        createdBy: f.userId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `create:${id}`,
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: id },
    });
    if (!setup) await installLegacyTaskStatusPreset(seed.db, id, "running");
    return { id, number };
  }
  async function state(id: string) {
    return (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, id)))[0];
  }
  async function owners(id: string) {
    return seed.db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.taskId, id));
  }
  async function usage(runtimeId: string) {
    const [row] = (
      await seed.db.execute<{ used: number }>(sql`SELECT ${runtimeSlotUsageSql(runtimeId)} AS used`)
    ).rows;
    return row?.used;
  }
  async function proof(id: number) {
    await seed.db.transaction(async (tx) => {
      const [hint] = await tx.select().from(agents).where(eq(agents.id, id));
      if (!hint?.runtimeId) throw new Error("missing runtime");
      await lockRuntimeCapacity(tx, hint.runtimeId);
      await tx.select().from(tasks).where(eq(tasks.id, hint.taskId)).for("update");
      await tx.select().from(taskStates).where(eq(taskStates.taskId, hint.taskId)).for("update");
      const [a] = await tx.select().from(agents).where(eq(agents.id, id)).for("update");
      const [owner] = await tx
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, id));
      if (!a?.runtimeId || !a.turnIncarnationId || !owner)
        throw new Error("missing exact stop owner");
      const fact = await appendAndProjectAgentLifecycle(tx, {
        taskId: a.taskId,
        agentId: id,
        previousLifecycleEventId: a.lastLifecycleEventId,
        subjectAlreadyLocked: true,
        dedupeKey: `proof:${owner.id}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: id,
          runtimeId: a.runtimeId,
          executionGeneration: a.executionGeneration,
          spawnIncarnationId: a.turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      });
      const [stop] = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, a.taskId),
            eq(taskEffects.agentId, String(id)),
            eq(taskEffects.runtimeId, a.runtimeId),
            eq(taskEffects.executionGeneration, a.executionGeneration),
            eq(taskEffects.spawnIncarnationId, a.turnIncarnationId),
            eq(taskEffects.effectKind, "runtime_stop"),
            sql`${taskEffects.payload}->'taskPause'->>'resumeOwnerId'=${owner.id}`,
          ),
        )
        .for("update");
      if (!stop) throw new Error("exact retained stop missing");
      await settleTaskPauseStopEvidence(tx, stop, { kind: "exited", id: fact.event.id });
    });
  }

  it.each(["goal", "collab"] as const)(
    "waits for runtime before taking routed %s-child owners",
    async (parentKind) => {
      const f = await fixture({ goal: parentKind === "goal" });
      if (parentKind === "collab") await updateTaskPolicy(seed.db, f.taskId, { kind: "collab" });
      const c = await child(f, f.taskId, true);
      await seed.db
        .update(tasks)
        .set({
          runtimeId: f.runtimeId,
          autoStartRequestedAt: new Date(),
          userManaged: false,
          ...(parentKind === "collab" ? { goalTaskId: null } : {}),
        })
        .where(eq(tasks.id, c.id));
      const entered = barrier();
      const released = barrier();
      const holder = actor.db.transaction(async (tx) => {
        await lockRuntimeCapacity(tx, f.runtimeId);
        entered.release();
        await released.wait;
      });
      const holderSettled = Promise.allSettled([holder]);
      await entered.wait;
      const routed = startRoutedTask(competitor.db, c.id);
      const routedSettled = Promise.allSettled([routed]);
      try {
        await env.waitUntilBlocked(competitor, { operation: routed });
        // A pauser already owning runtime capacity must still be able to acquire
        // the parent. NOWAIT makes a parent-first routing regression deterministic.
        await seed.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT id FROM tasks WHERE id=${f.taskId} FOR NO KEY UPDATE NOWAIT`);
        });
      } finally {
        released.release();
        await Promise.all([holderSettled, routedSettled]);
      }
      expect((await holderSettled)[0].status).toBe("fulfilled");
      expect((await routedSettled)[0]).toMatchObject({ status: "fulfilled", value: "waiting" });
    },
  );

  it("waits for runtime before the terminal owners of a blocked routed collab child", async () => {
    const f = await fixture();
    await updateTaskPolicy(seed.db, f.taskId, { kind: "collab" });
    const c = await child(f, f.taskId, true);
    await seed.db
      .update(tasks)
      .set({
        runtimeId: f.runtimeId,
        autoStartRequestedAt: new Date(),
        userManaged: false,
        goalTaskId: null,
      })
      .where(eq(tasks.id, c.id));
    // Permanently model-incompatible: the routed start closes the child failed.
    await seed.db
      .update(runtimes)
      .set({ availableAdapters: [] })
      .where(eq(runtimes.id, f.runtimeId));
    const entered = barrier();
    const released = barrier();
    let holderSettled: Promise<PromiseSettledResult<void>[]> | undefined;
    const claim = terminalTransition.claimTaskCloseTransition;
    // A pauser takes the runtime between the routed assessment and the close.
    vi.spyOn(terminalTransition, "claimTaskCloseTransition").mockImplementation(async (...args) => {
      holderSettled = Promise.allSettled([
        actor.db.transaction(async (tx) => {
          await lockRuntimeCapacity(tx, f.runtimeId);
          entered.release();
          await released.wait;
        }),
      ]);
      await entered.wait;
      return claim(...args);
    });
    const routed = startRoutedTask(competitor.db, c.id);
    const routedSettled = Promise.allSettled([routed]);
    try {
      await entered.wait;
      await env.waitUntilBlocked(competitor, { operation: routed });
      await seed.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id=${f.taskId} FOR NO KEY UPDATE NOWAIT`);
      });
    } finally {
      released.release();
      await Promise.all([holderSettled, routedSettled]);
      vi.restoreAllMocks();
    }
    expect((await holderSettled)?.[0]?.status).toBe("fulfilled");
    expect((await routedSettled)[0]).toMatchObject({ status: "fulfilled", value: "failed" });
  });

  it("admits a routed collab child only under its executing parent, parent before child", async () => {
    const f = await fixture();
    await updateTaskPolicy(seed.db, f.taskId, { kind: "collab" });
    const c = await child(f, f.taskId, true);
    await seed.db
      .update(tasks)
      .set({
        runtimeId: f.runtimeId,
        autoStartRequestedAt: new Date(),
        userManaged: false,
        goalTaskId: null,
      })
      .where(eq(tasks.id, c.id));
    const [row] = await seed.db.select().from(tasks).where(eq(tasks.id, c.id));
    const config = (await readScheduledDispatchConfigurations(seed.db, [c.id])).get(c.id);
    await mockFixtureGitStart();
    if (!row || !config) throw new Error("routed collab child fixture missing");
    const spawnConfig = await resolveCoordinatorStartConfig(
      seed.db,
      row,
      config.workflow,
      config.coordinatorRole,
    );
    const entered = barrier();
    const released = barrier();
    // The collab's cancellation holds the parent and commits it closed while
    // the child cascade is still pending.
    const holder = actor.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id=${f.taskId} FOR NO KEY UPDATE`);
      entered.release();
      await released.wait;
      await tx
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "abandoned",
          closureCause: "user",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, f.taskId));
    });
    const holderSettled = Promise.allSettled([holder]);
    await entered.wait;
    const admission = spawnCoordinatorAndDeliverTask(competitor.db, {
      task: row,
      project: config.project,
      coordinatorRoleId: config.coordinatorRole.id,
      rt: { id: f.runtimeId },
      spawnConfig,
      autoResumeOnQuota: false,
      action: { commandId: `routing-start:${c.id}` },
      ingress: "scheduler",
      pinTaskRuntime: true,
      requireRoutedStartDemand: true,
    });
    const admissionSettled = Promise.allSettled([admission]);
    try {
      await env.waitUntilBlocked(competitor, { operation: admission });
      // Admission waits on the parent without holding the child.
      await seed.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id=${c.id} FOR NO KEY UPDATE NOWAIT`);
      });
    } finally {
      released.release();
      await Promise.all([holderSettled, admissionSettled]);
    }
    expect((await holderSettled)[0].status).toBe("fulfilled");
    const [settled] = await admissionSettled;
    expect(settled.status).toBe("rejected");
    expect(settled.status === "rejected" ? String(settled.reason) : "").toContain(
      "is not executing",
    );
    const [state] = await seed.db.select().from(taskStates).where(eq(taskStates.taskId, c.id));
    expect(state?.phase).toBe("setup");
  });

  for (const first of ["pause", "create"] as const)
    it(`${first} wins goal pause/create_child serialization`, async () => {
      const f = await fixture({ goal: true });
      const session = await runtimeSession(f);
      const input = { title: "Racing child", assignment: "Do work", workflow: "Code" };
      const [workflow] = await seed.db
        .execute<{ name: string }>(sql`SELECT name FROM workflows WHERE id=${f.workflowId}`)
        .then((r) => r.rows);
      if (!workflow) throw new Error("missing workflow");
      input.workflow = workflow.name;
      const gate = gateBeforeCommit(actor);
      const firstOp =
        first === "pause"
          ? pauseTaskExecution(gate.db, command(f, "pause"))
          : mcpCreateGoalChild(gate.db, session, { user_managed: false, ...input });
      const firstSettled = Promise.allSettled([firstOp]);
      await awaitCommit(gate, firstOp);
      const secondOp =
        first === "pause"
          ? mcpCreateGoalChild(competitor.db, session, { user_managed: false, ...input })
          : pauseTaskExecution(competitor.db, command(f, "pause"));
      const secondSettled = Promise.allSettled([secondOp]);
      try {
        await env.waitUntilBlocked(competitor, { operation: secondOp });
      } finally {
        gate.release();
        await Promise.all([firstSettled, secondSettled]);
      }
      const firstResult = (await firstSettled)[0];
      expect(firstResult.status, formatSettledOperation(`first ${first}`, firstResult)).toBe(
        "fulfilled",
      );
      const second = (await secondSettled)[0];
      const children = await seed.db.select().from(tasks).where(eq(tasks.goalTaskId, f.taskId));
      if (first === "pause") {
        expect(second).toMatchObject({
          status: "rejected",
          reason: { message: "Task paused by user. ask_user if you are blocked" },
        });
        expect(children).toHaveLength(0);
      } else {
        expect(second.status, formatSettledOperation("second pause", second)).toBe("fulfilled");
        expect(children).toHaveLength(1);
        if (!children[0]) throw new Error("child missing");
        expect((await state(children[0].id))?.pausedAt).not.toBeNull();
      }
      expect((await state(f.taskId))?.pausedAt).not.toBeNull();
    });

  for (const first of ["pause", "approval"] as const)
    it(`${first} wins pause/approval without waking paused work`, async () => {
      const f = await fixture({ planning: true });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(seed.db, {
        taskId: f.taskId,
        planId,
        content: "Approved plan",
      });
      const approval = { taskId: f.taskId, planId, userId: f.userId };
      const gate = gateBeforeCommit(actor);
      const firstOp =
        first === "pause"
          ? pauseTaskExecution(gate.db, command(f, "pause"))
          : recordPlanApproval(gate.db, approval);
      const firstSettled = Promise.allSettled([firstOp]);
      await awaitCommit(gate, firstOp);
      const secondOp =
        first === "pause"
          ? recordPlanApproval(competitor.db, approval)
          : pauseTaskExecution(competitor.db, command(f, "pause"));
      const secondSettled = Promise.allSettled([secondOp]);
      try {
        await env.waitUntilBlocked(competitor, { operation: secondOp });
      } finally {
        gate.release();
        await Promise.all([firstSettled, secondSettled]);
      }
      expect((await firstSettled)[0].status).toBe("fulfilled");
      expect((await secondSettled)[0].status).toBe("fulfilled");
      const before = await seed.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, f.taskId));
      await releaseApprovedPlan(seed.db, { taskId: f.taskId });
      expect((await state(f.taskId))?.pausedAt).not.toBeNull();
      expect(
        (await seed.db.select().from(plans).where(eq(plans.id, planId)))[0]?.approvalStatus,
      ).toBe("approved");
      expect(
        await seed.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId)),
      ).toEqual(before);
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, f.taskId)),
      ).toMatchObject([{ dispatchClaimedAt: null, sentSpawnIncarnationId: null }]);
    });

  it("cascades only goal-owned live descendants and refuses child resume under paused goal", async () => {
    const f = await fixture({ goal: true });
    const c = await child(f);
    const nested = await child(f, c.id);
    const closed = await child(f, f.taskId, true);
    const promoted = await child(f, f.taskId, true);
    await installLegacyTaskStatusPreset(seed.db, closed.id, "completed");
    const session = await runtimeSession(f);
    await mcpPromoteTaskToBacklog(seed.db, session, {
      task_id: formatTaskRef(session.projectSlug, promoted.number),
    });
    const detached = await child(f, promoted.id);
    await seed.db
      .update(tasks)
      .set({ goalTaskId: null, parentTaskId: null })
      .where(eq(tasks.id, detached.id));
    const result = await pauseTaskExecution(actor.db, command(f, "cascade"));
    expect(result.affectedTaskIds.sort()).toEqual([f.taskId, c.id, nested.id].sort());
    for (const id of result.affectedTaskIds) expect((await state(id))?.pausedAt).not.toBeNull();
    for (const id of [closed.id, promoted.id, detached.id])
      expect((await state(id))?.pausedAt).toBeNull();
    await expect(
      resumeTaskExecution(competitor.db, { ...command(f, "child-resume"), taskId: c.id }),
    ).rejects.toMatchObject({ code: "paused_goal" });
    await mcpCancelGoalChild(competitor.db, session, {
      task_id: formatTaskRef(session.projectSlug, c.number),
    });
    expect(await state(c.id)).toMatchObject({
      phase: "closed",
      outcome: "abandoned",
      pausedAt: null,
      pausedBy: null,
    });
  });
  it("child-local pause leaves goal and siblings running", async () => {
    const f = await fixture({ goal: true });
    const c = await child(f);
    const sibling = await child(f);
    const result = await pauseTaskExecution(actor.db, { ...command(f, "local"), taskId: c.id });
    expect(result.affectedTaskIds).toEqual([c.id]);
    expect((await state(c.id))?.pausedAt).not.toBeNull();
    expect((await state(f.taskId))?.pausedAt).toBeNull();
    expect((await state(sibling.id))?.pausedAt).toBeNull();
    await resumeTaskExecution(competitor.db, { ...command(f, "resume-local"), taskId: c.id });
    expect((await state(c.id))?.pausedAt).toBeNull();
  });

  for (const reason of ["exceeds_limit", "insufficient_slots"] as const)
    it(`second-runtime ${reason} refuses the entire resume set atomically`, async () => {
      const f = await fixture({ worker: true });
      if (!f.worker) throw new Error("missing worker");
      const second = await createTestRuntime(seed.db, {
        accountId: f.accountId,
      });
      await process(f.worker.id, second.runtimeId);
      let extraId: number | null = null;
      if (reason === "exceeds_limit") {
        const [extra] = await seed.db
          .insert(agents)
          .values({
            taskId: f.taskId,
            roleId: f.workerRoleId,
            wireName: "extra_worker",
            worktreePath: "",
            branchName: "",
            state: "unknown",
            agentConfig: { type: "claude", model: "sonnet" },
          })
          .returning({ id: agents.id });
        if (!extra) throw new Error("extra resume agent missing");
        extraId = extra.id;
        await process(extraId, second.runtimeId);
      }
      await pauseTaskExecution(actor.db, command(f, "pause-two"));
      await proof(f.coordinator.id);
      await proof(f.worker.id);
      if (extraId !== null) await proof(extraId);
      await seed.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
      await seed.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, second.runtimeId));
      if (reason === "insufficient_slots") {
        const outsider = await fixture();
        await process(outsider.coordinator.id, second.runtimeId);
      }
      const before = await owners(f.taskId);
      const effects = await seed.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, f.taskId));
      await expect(
        resumeTaskExecution(competitor.db, command(f, "refuse-two")),
      ).rejects.toMatchObject({
        name: "TaskResumeCapacityError",
        runtimeId: second.runtimeId,
        requested: reason === "exceeds_limit" ? 2 : 1,
        free: reason === "exceeds_limit" ? 1 : 0,
        reason,
      });
      expect(await owners(f.taskId)).toEqual(before);
      expect(
        await seed.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.taskId)),
      ).toEqual(effects);
      expect((await state(f.taskId))?.pausedAt).not.toBeNull();
      expect(await usage(f.runtimeId)).toBe(0);
    });

  it("duplicate concurrent resumes admit once and repair waits without a reservation gap or duplicate successor", async () => {
    const f = await fixture();
    await seed.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    await pauseTaskExecution(seed.db, command(f, "pause-proof"));
    const [owner] = await owners(f.taskId);
    if (!owner) throw new Error("missing owner");
    const resume = command(f, "resume-once");
    const gate = gateBeforeCommit(actor);
    const first = resumeTaskExecution(gate.db, resume);
    const firstSettled = Promise.allSettled([first]);
    await awaitCommit(gate, first);
    const duplicate = resumeTaskExecution(competitor.db, resume);
    const duplicateSettled = Promise.allSettled([duplicate]);
    try {
      await env.waitUntilBlocked(competitor, { operation: duplicate });
      expect((await state(f.taskId))?.pausedAt).not.toBeNull();
    } finally {
      gate.release();
      await Promise.all([firstSettled, duplicateSettled]);
    }
    expect((await firstSettled)[0].status).toBe("fulfilled");
    expect((await duplicateSettled)[0]).toMatchObject({
      status: "fulfilled",
      value: { replayed: true },
    });
    expect(await usage(f.runtimeId)).toBe(1);
    for (let retry = 0; retry < 2; retry++)
      expect(await reconcileAdmittedTaskResumeOwner(seed.db, owner.id)).toMatchObject({
        outcome: "waiting",
      });
    expect((await owners(f.taskId))[0]).toMatchObject({
      state: "admitted",
      stopProvenAt: null,
      successorSpawnIncarnationId: null,
    });
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn"))),
    ).toHaveLength(0);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id)),
    ).toHaveLength(0);
    await proof(f.coordinator.id);
    expect(await usage(f.runtimeId)).toBe(1);
    const outsider = await fixture();
    await seed.db
      .update(agents)
      .set({ runtimeId: f.runtimeId, state: "unknown", pid: null, processUnconfirmedAt: null })
      .where(eq(agents.id, outsider.coordinator.id));
    await expect(
      seed.db.transaction((tx) =>
        reserveRuntimeSlotsAllOrNothing(tx, [
          { runtimeId: f.runtimeId, agentIds: [outsider.coordinator.id] },
        ]),
      ),
    ).resolves.toMatchObject({ ok: false, reason: "insufficient_slots", free: 0 });
    const repairGate = gateBeforeCommit(actor);
    const repair = reconcileAdmittedTaskResumeOwner(repairGate.db, owner.id);
    const settledRepair = Promise.allSettled([repair]);
    await awaitCommit(repairGate, repair);
    const competingRepair = reconcileAdmittedTaskResumeOwner(competitor.db, owner.id);
    const settledCompetitor = Promise.allSettled([competingRepair]);
    try {
      await env.waitUntilBlocked(competitor, { operation: competingRepair });
      expect(await usage(f.runtimeId)).toBe(1);
    } finally {
      repairGate.release();
      await Promise.all([settledRepair, settledCompetitor]);
    }
    expect((await settledRepair)[0]).toMatchObject({
      status: "fulfilled",
      value: { outcome: "succeeded" },
    });
    expect((await settledCompetitor)[0]).toMatchObject({
      status: "fulfilled",
      value: { outcome: "succeeded" },
    });
    const [launching] = await owners(f.taskId);
    expect(launching?.state).toBe("launching");
    expect(launching?.stopProofId).toBeTypeOf("string");
    expect(await usage(f.runtimeId)).toBe(1);
    const launches = await seed.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      spawnIncarnationId: launching?.successorSpawnIncarnationId,
      dispatchedAt: null,
    });
    const [a] = await seed.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    expect(a).toMatchObject({
      pid: null,
      turnIncarnationId: launching?.successorSpawnIncarnationId,
    });
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f.coordinator.id)),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskExecutionResumed"))),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(taskAgentPauseScopes)
        .where(eq(taskAgentPauseScopes.taskId, f.taskId)),
    ).toHaveLength(0);
    if (!a || !launching?.successorSpawnIncarnationId) throw new Error("successor handoff missing");
    const successorIncarnation = launching.successorSpawnIncarnationId;
    const handoffGate = gateBeforeCommit(actor);
    const handoff = handoffGate.db.transaction(async (tx) => {
      await lockRuntimeCapacity(tx, f.runtimeId);
      await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update");
      await tx.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)).for("update");
      await tx.select().from(agents).where(eq(agents.id, a.id)).for("update");
      await appendAndProjectAgentLifecycle(tx, {
        taskId: f.taskId,
        agentId: a.id,
        previousLifecycleEventId: a.lastLifecycleEventId,
        subjectAlreadyLocked: true,
        dedupeKey: `successor-spawned:${launching.id}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId: a.id,
          runtimeId: f.runtimeId,
          executionGeneration: a.executionGeneration,
          spawnIncarnationId: successorIncarnation,
          pid: 777,
          turnEpoch: 0,
        },
      });
      await settleTaskResumeLaunchInTransaction(
        tx,
        {
          agentId: a.id,
          runtimeId: f.runtimeId,
          executionGeneration: a.executionGeneration,
          spawnIncarnationId: successorIncarnation,
        },
        "spawned",
      );
    });
    const settledHandoff = Promise.allSettled([handoff]);
    await awaitCommit(handoffGate, handoff);
    const contender = competitor.db.transaction((tx) =>
      reserveRuntimeSlotsAllOrNothing(tx, [
        { runtimeId: f.runtimeId, agentIds: [outsider.coordinator.id] },
      ]),
    );
    const settledContender = Promise.allSettled([contender]);
    try {
      await env.waitUntilBlocked(competitor, { operation: contender });
      expect(await usage(f.runtimeId)).toBe(1);
    } finally {
      handoffGate.release();
      await Promise.all([settledHandoff, settledContender]);
    }
    expect((await settledHandoff)[0].status).toBe("fulfilled");
    expect((await settledContender)[0]).toMatchObject({
      status: "fulfilled",
      value: { ok: false, reason: "insufficient_slots", free: 0 },
    });
    expect(await owners(f.taskId)).toHaveLength(0);
    expect(await usage(f.runtimeId)).toBe(1);
    expect((await seed.db.select().from(agents).where(eq(agents.id, a.id)))[0]).toMatchObject({
      pid: 777,
      turnIncarnationId: successorIncarnation,
    });
  });

  it("older accepted FIFO launch demand keeps its slot ahead of a later whole-set resume", async () => {
    const f = await fixture();
    await seed.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    await connectTestRuntime(seed.db, f.runtimeId);
    const older = await fixture();
    await seed.db.update(tasks).set({ runtimeId: f.runtimeId }).where(eq(tasks.id, older.taskId));
    // Seed an accepted, never-started demand rather than a live process reservation.
    await seed.db
      .update(agents)
      .set({ state: "unknown", pid: null, processUnconfirmedAt: null, lastSpawnAt: null })
      .where(eq(agents.id, older.coordinator.id));
    const { requested, incarnation } = await process(older.coordinator.id, f.runtimeId, false);
    const [a] = await seed.db.select().from(agents).where(eq(agents.id, older.coordinator.id));
    if (!a) throw new Error("missing older demand");
    await seed.db.transaction((tx) =>
      armLifecycleEffects(
        tx,
        { taskId: older.taskId, lifecycleEventId: requested.event.id, originCycle: 1 },
        preallocateEffectIntents([
          {
            kind: "runtime_spawn",
            target: String(a.id),
            payload: { requestId: newWireCommandId(), firstStart: true, restartBudget: "none" },
            runtimeOwner: {
              agentId: String(a.id),
              runtimeId: f.runtimeId,
              executionGeneration: a.executionGeneration,
              spawnIncarnationId: incarnation,
            },
          },
        ]),
      ),
    );
    await seed.db
      .update(taskEffects)
      .set({ demandAt: sql`date_trunc('milliseconds', now())-interval '1 hour'` })
      .where(eq(taskEffects.taskId, older.taskId));
    await pauseTaskExecution(actor.db, command(f, "pause-fifo"));
    await proof(f.coordinator.id);
    await expect(
      resumeTaskExecution(competitor.db, command(f, "resume-fifo")),
    ).rejects.toMatchObject({ reason: "insufficient_slots", requested: 1, free: 0 });
    expect((await state(f.taskId))?.pausedAt).not.toBeNull();
    expect((await owners(f.taskId))[0]?.state).toBe("remembered");
    expect(
      (
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, older.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
          )
      )[0]?.state,
    ).toBe("pending");
  });

  it("Pool nonruntime memory refuses pause committed during unlocked prepare", async () => {
    const f = await fixture();
    const session = { ...buildMcpSession(f, "coordinator"), source: "client_mcp" as const };
    const prepared = barrier();
    const release = barrier();
    const mutate = vi.fn(() => Promise.resolve("written"));
    const memory = withRuntimeMcpMemoryMutationFence(
      actor.db,
      session,
      "save_memory",
      async () => {
        prepared.release();
        await release.wait;
        return { value: "prepared" };
      },
      mutate,
    );
    const settled = Promise.allSettled([memory]);
    await prepared.wait;
    await assertSessionConnectionFree(actor);
    try {
      await pauseTaskExecution(competitor.db, command(f, "pause-memory"));
    } finally {
      release.release();
      await settled;
    }
    expect((await settled)[0]).toMatchObject({
      status: "rejected",
      reason: { message: "Task paused by user. ask_user if you are blocked" },
    });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("locked MCP mutation waits for pause commit then refuses without invoking its writer", async () => {
    const f = await fixture();
    const session = await runtimeSession(f);
    const gate = gateBeforeCommit(actor);
    const pause = pauseTaskExecution(gate.db, command(f, "pause-mcp"));
    const settledPause = Promise.allSettled([pause]);
    await awaitCommit(gate, pause);
    const mutate = vi.fn(() => Promise.resolve("written"));
    const mutation = withRuntimeMcpMutationFence(competitor.db, session, "create_todo", mutate);
    const settled = Promise.allSettled([mutation]);
    try {
      await env.waitUntilBlocked(competitor, { operation: mutation });
    } finally {
      gate.release();
      await Promise.all([settledPause, settled]);
    }
    expect((await settledPause)[0].status).toBe("fulfilled");
    expect((await settled)[0]).toMatchObject({
      status: "rejected",
      reason: { message: "Task paused by user. ask_user if you are blocked" },
    });
    expect(mutate).not.toHaveBeenCalled();
  });
  for (const first of ["pause", "result"] as const)
    it(`${first} wins native Result vs parent pause under runtime-first applicability`, async () => {
      const f = await fixture({ goal: true });
      const c = await child(f);
      await updateTaskPolicy(seed.db, c.id, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      const [coordinator] = await seed.db
        .insert(agents)
        .values({
          taskId: c.id,
          roleId: f.coordinatorRoleId,
          wireName: "coordinator",
          state: "unknown",
          worktreePath: "",
          branchName: "",
          agentConfig: { type: "claude", model: "sonnet" },
        })
        .returning({ id: agents.id });
      if (!coordinator) throw new Error("child coordinator missing");
      await process(coordinator.id, f.runtimeId);
      const [a] = await seed.db.select().from(agents).where(eq(agents.id, coordinator.id));
      if (!a) throw new Error("child process missing");
      const submission = {
        taskId: c.id,
        projectId: f.projectId,
        coordinatorAgentId: a.id,
        executionGeneration: a.executionGeneration,
        expectedCycle: 1,
        request: { commandId: ulid(), summary: "Itemless result", include: [] },
        repository: null,
      };
      const gate = gateBeforeCommit(actor);
      const firstOp =
        first === "pause"
          ? pauseTaskExecution(gate.db, command(f, "pause-native"))
          : commitResultSubmission(gate.db, submission);
      const firstSettled = Promise.allSettled([firstOp]);
      await awaitCommit(gate, firstOp);
      const secondOp =
        first === "pause"
          ? commitResultSubmission(competitor.db, submission)
          : pauseTaskExecution(competitor.db, command(f, "pause-native"));
      const secondSettled = Promise.allSettled([secondOp]);
      try {
        await env.waitUntilBlocked(competitor, { operation: secondOp });
        const [blocked] = await env.readCommitted<{ query: string }>(
          "SELECT query FROM pg_stat_activity WHERE pid=$1",
          [competitor.pid],
        );
        expect(blocked?.query).toMatch(/runtime_authority_gates|runtimes/);
      } finally {
        gate.release();
        await Promise.all([firstSettled, secondSettled]);
      }
      expect((await firstSettled)[0].status).toBe("fulfilled");
      const second = (await secondSettled)[0];
      const attempts = await seed.db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.taskId, c.id));
      if (first === "pause") {
        expect(second).toMatchObject({
          status: "rejected",
          reason: { message: "Task paused by user. ask_user if you are blocked" },
        });
        expect(attempts).toHaveLength(0);
      } else {
        expect(second.status).toBe("fulfilled");
        expect(attempts).toHaveLength(1);
      }
      expect((await state(f.taskId))?.pausedAt).not.toBeNull();
      expect((await state(c.id))?.pausedAt).not.toBeNull();
    });
  for (const first of ["pause", "mutation"] as const)
    it(`${first} wins cross-task validator MCP applicability locks`, async () => {
      const f = await fixture({ goal: true });
      const c = await child(f);
      const host = await fixture();
      await seed.db.insert(agents).values({
        taskId: c.id,
        roleId: f.coordinatorRoleId,
        wireName: "coordinator",
        state: "unknown",
        worktreePath: "",
        branchName: "",
        agentConfig: { type: "claude", model: "sonnet" },
      });
      const result = await seedSubmittedResultV2(seed.db, c.id);
      const session = {
        ...(await runtimeSession(host)),
        role: "worker" as const,
        isValidator: true,
      };
      await seedValidationRound(
        seed.db,
        { ...f, taskId: c.id, taskNumber: c.number },
        {
          target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
          passes: [
            {
              kind: "result",
              requestedRoleId: host.coordinatorRoleId,
              requestedRoleSlug: "reviewer",
              validatorAgentId: host.coordinator.id,
              validatorExecutionGeneration: session.executionGeneration,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "coordinator",
              status: "running",
            },
          ],
        },
      );
      const mutate = vi.fn(() => Promise.resolve("completed"));
      const gate = gateBeforeCommit(actor);
      const firstOp =
        first === "pause"
          ? pauseTaskExecution(gate.db, command(f, "pause-validator"))
          : withRuntimeMcpMutationFence(gate.db, session, "complete_validation", mutate);
      const firstSettled = Promise.allSettled([firstOp]);
      await awaitCommit(gate, firstOp);
      const secondOp =
        first === "pause"
          ? withRuntimeMcpMutationFence(competitor.db, session, "complete_validation", mutate)
          : pauseTaskExecution(competitor.db, command(f, "pause-validator"));
      const secondSettled = Promise.allSettled([secondOp]);
      try {
        await env.waitUntilBlocked(competitor, { operation: secondOp });
      } finally {
        gate.release();
        await Promise.all([firstSettled, secondSettled]);
      }
      expect((await firstSettled)[0].status).toBe("fulfilled");
      const second = (await secondSettled)[0];
      if (first === "pause") {
        expect(second).toMatchObject({
          status: "rejected",
          reason: { message: "Task paused by user. raise_blocker if you are blocked" },
        });
        expect(mutate).not.toHaveBeenCalled();
      } else {
        expect(second.status).toBe("fulfilled");
        expect(mutate).toHaveBeenCalledOnce();
      }
      expect((await state(host.taskId))?.pausedAt).toBeNull();
      expect((await state(c.id))?.pausedAt).not.toBeNull();
      expect((await state(f.taskId))?.pausedAt).not.toBeNull();
      expect((await owners(host.taskId))[0]).toMatchObject({
        agentId: host.coordinator.id,
        state: "remembered",
      });
    });
});
