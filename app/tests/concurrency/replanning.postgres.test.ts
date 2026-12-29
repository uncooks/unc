import { updateTaskPolicy } from "../helpers/fixtures";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { mcpAskUser } from "@/server/engine/todo-create";
import {
  answerQuestionAsUser,
  runBrowserQuestionAction,
  type BrowserQuestionCommand,
} from "@/server/engine/todos";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { flushBackgroundWork } from "@/server/engine/background";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { tryIncrementAndMaybeError } from "@/server/engine/system-input-counter";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { ulid } from "ulid";
import { openRound } from "@/server/engine/validation-rounds";
import { requestTaskReplanning } from "@/server/engine/replanning";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import {
  agents,
  pendingAgentInputs,
  plans,
  taskStates,
  resultAttempts,
  validationRounds,
  validations,
  events,
  todos,
  taskEffects,
} from "@/server/db/schema";
import { mcpCompleteTodo } from "@/server/engine/todos";
import { scaffoldTask, buildMcpSession, createValidatorTopology } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  runPostgresCleanup,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/engine/results/publication-intent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/engine/results/publication-intent")>();
  return { ...actual, freezeResultRepositoryEvidence: vi.fn(() => Promise.resolve(null)) };
});
import { freezeResultRepositoryEvidence } from "@/server/engine/results/publication-intent";
import { submitResult } from "@/server/engine/results/service";

vi.mock("@/server/runtime/commands", { spy: true });
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
const runtimeFixture = currentRuntimeConnectionMock(runtimeConnection);
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { PLAN_APPROVED } from "@/server/engine/messages";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";

vi.mock("@/server/runtime/signals/agent-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/signals/agent-state")>();
  return { ...actual, maybeNotifyCoordinatorForWorkerSignal: vi.fn(() => Promise.resolve()) };
});

describePostgres("replanning transaction ordering", () => {
  let env: PostgresTestEnv;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "replanning", schema: { kind: "app" } });
  }, 180_000);
  // Only the database is shared. Each case owns its sessions and closes them when it ends,
  // so finished cases' idle backends do not accumulate until the file's teardown.
  const actors: PostgresSession[] = [];
  async function caseSession(name: string, options?: Parameters<PostgresTestEnv["session"]>[1]) {
    const actor = await env.session(name, options);
    actors.push(actor);
    return actor;
  }
  afterEach(async () => {
    await runPostgresCleanup([
      flushBackgroundWork,
      ...actors.splice(0).map((actor) => () => actor.end()),
    ]);
  });
  afterAll(async () => {
    await env.destroy();
  });
  beforeEach(() => {
    vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation(
      runtimeFixture.authorityForRuntime,
    );
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
    runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  });

  it("retries its prelock and cancels Result validation admitted while waiting for the task lock", async () => {
    const seed = await caseSession("validation admission seed");
    const s = await scaffoldTask(seed.db, {
      taskStatus: "planning",
      coordinatorState: "idle",
      withWorker: false,
    });
    await createValidatorTopology(seed.db, s, { count: 1 });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
    await seed.db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, s.taskId));
    await updateTaskPolicy(seed.db, s.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const result = await commitResultSubmission(seed.db, {
      taskId: s.taskId,
      projectId: s.projectId,
      coordinatorAgentId: s.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Review evidence", include: [] },
      repository: null,
    });
    const holder = await caseSession("validation admission holder");
    const admitter = await caseSession("validation admission");
    const replanQueries: string[] = [];
    const replanner = await caseSession("validation admission replan", {
      onQuery: (query) => replanQueries.push(query),
    });
    const input = {
      taskId: s.taskId,
      projectId: s.projectId,
      planId,
      userId: s.userId,
      commandId: ulid(),
      instructions: "Replace the reviewed Plan",
    };
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
    const admission = openRound(admitter.db, {
      target: {
        kind: "result",
        taskId: s.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      },
      requester: { kind: "system", validatorOwnerTaskId: s.taskId },
      passes: [{ assignment: "Review the Result" }],
    });
    const admitted = Promise.allSettled([admission]);
    let replanning: ReturnType<typeof requestTaskReplanning>;
    let replanned:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof requestTaskReplanning>>>[]>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(admitter, { operation: admission })).toContain(holder.pid);
      // Admission queues first; the replanner discovers no committed round before waiting.
      replanning = requestTaskReplanning(replanner.db, input);
      replanned = Promise.allSettled([replanning]);
      expect(await env.waitUntilBlocked(replanner, { operation: replanning })).not.toHaveLength(0);
    } finally {
      await holder.query("COMMIT");
      await admitted;
      await replanned;
    }
    const opened = await admission;
    const accepted = await replanning;
    expect(
      (
        await seed.db.select().from(validationRounds).where(eq(validationRounds.id, opened.roundId))
      )[0],
    ).toMatchObject({ status: "cancelled" });
    const passes = await seed.db
      .select()
      .from(validations)
      .where(eq(validations.roundId, opened.roundId));
    expect(passes).toHaveLength(1);
    expect(passes[0]?.status).toBe("cancelled");
    expect(replanQueries.filter((query) => query === "begin").length).toBeGreaterThanOrEqual(2);
    expect(
      (
        await seed.db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attemptId))
      )[0]?.state,
    ).toBe("changes_requested");
    expect(
      (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
    ).toMatchObject({ phase: "plan", planGate: "authoring" });
    expect(await requestTaskReplanning(seed.db, input)).toEqual(accepted);
    expect(
      await env.readCommitted<{ count: string }>(
        "SELECT count(*)::text AS count FROM events WHERE task_id = $1 AND event_type = 'TaskReplanningRequested'",
        [s.taskId],
      ),
    ).toEqual([{ count: "1" }]);
    expect(
      await env.readCommitted<{ count: string }>(
        "SELECT count(*)::text AS count FROM pending_agent_inputs WHERE task_id = $1 AND notification_id LIKE 'replanning:%'",
        [s.taskId],
      ),
    ).toEqual([{ count: "1" }]);
  });

  it("trips a worker threshold once when replanning wins admission", async () => {
    const seed = await caseSession("counter seed");
    const nudger = await caseSession("counter nudger");
    const replanner = await caseSession("counter replan");
    const s = await scaffoldTask(seed.db, { taskStatus: "planning", withWorker: true });
    if (!s.worker) throw new Error("worker missing");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
    await seed.db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, s.taskId));
    await seed.db.update(agents).set({ systemInputCount: 14 }).where(eq(agents.id, s.worker.id));
    const admissionReady = barrier();
    const enterThreshold = barrier();
    let calls = 0;
    const authority: SessionAuthority = {
      runtimeId: "counter-test",
      connectionId: "counter-test",
      activeConnectionSeq: 1,
      assertHeld: () => Promise.resolve(),
      async runFenced(db, mutate) {
        if (++calls === 1) {
          admissionReady.release();
          await enterThreshold.wait;
        }
        return db.transaction(mutate);
      },
    };
    const opts = {
      taskId: s.taskId,
      agentId: s.worker.id,
      kind: "incomplete_todos_nudge" as const,
      expectedExecutionGeneration: 0,
    };
    const nudge = tryIncrementAndMaybeError(nudger.db, opts, authority);
    await admissionReady.wait;
    // Replanning commits before either nudge enters the atomic threshold transaction.
    await requestTaskReplanning(replanner.db, {
      taskId: s.taskId,
      projectId: s.projectId,
      planId,
      userId: s.userId,
      commandId: ulid(),
      instructions: "Revise",
    });
    // Planning does not hold a todo reminder: the charge serialized after the
    // replanning commit still spends the last budget unit.
    expect(await tryIncrementAndMaybeError(seed.db, opts)).toEqual({
      allowed: true,
      errored: true,
    });
    enterThreshold.release();
    expect(await nudge).toEqual({ allowed: false, errored: true });
    const [tripped] = await seed.db.select().from(agents).where(eq(agents.id, s.worker.id));
    expect(tripped).toMatchObject({ state: "errored", systemInputCount: 15 });
  });

  it.each(["working", "idle"] as const)(
    "delivers to a %s coordinator and interrupts only the captured working turn",
    async (state) => {
      const seed = await caseSession("coordinator delivery");
      const s = await scaffoldTask(seed.db, {
        taskStatus: "planning",
        coordinatorState: state,
        withWorker: true,
      });
      const { runtimeId } = await createTestRuntime(seed.db, {
        accountId: s.accountId,
      });
      await connectTestRuntime(seed.db, runtimeId);
      const incarnation = crypto.randomUUID();
      await seed.db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: incarnation, turnEpoch: 7 })
        .where(eq(agents.id, s.coordinator.id));
      const planId = ulid();
      await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
      await seed.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      const commands: Parameters<typeof sendRuntimeCommand>[1][] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const accepted = await acceptRuntimeCommand(...args);
        commands.push(args[1]);
        return accepted;
      });
      const input = {
        taskId: s.taskId,
        projectId: s.projectId,
        planId,
        userId: s.userId,
        commandId: ulid(),
        instructions: "Capture this exact final text.",
      };
      await requestTaskReplanning(seed.db, input);
      // The framed input's tracked ACK settlement arms the independent interrupt.
      await flushBackgroundWork();
      const interrupts = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "replanning_interrupt")),
        );
      expect(interrupts).toHaveLength(state === "working" ? 1 : 0);
      if (state === "working")
        expect(interrupts[0]).toMatchObject({
          runtimeId,
          agentId: String(s.coordinator.id),
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          turnEpoch: 7,
        });
      await runEffectSweep(seed.db, { kinds: ["replanning_interrupt"], runtimeId });
      expect(commands.map((c) => c.type)).toEqual(
        state === "working" ? ["SendInput", "InterruptAgent"] : ["SendInput"],
      );
      expect(commands[0]).toMatchObject({ agentId: String(s.coordinator.id) });
      if (commands[0]?.type !== "SendInput") throw new Error("expected input");
      expect(commands[0].text).toContain(input.instructions);
      if (state === "working") {
        expect(commands[1]).toMatchObject({
          type: "InterruptAgent",
          agentId: String(s.coordinator.id),
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: incarnation,
          expectedTurnEpoch: 7,
        });
      }
      await seed.db.update(agents).set({ turnEpoch: 8 }).where(eq(agents.id, s.coordinator.id));
      await requestTaskReplanning(seed.db, input);
      await flushBackgroundWork();
      await runEffectSweep(seed.db, { kinds: ["replanning_interrupt"], runtimeId });
      expect(commands).toHaveLength(state === "working" ? 2 : 1);
    },
  );

  it("keeps an approval already sent before replanning and preserves unrelated input", async () => {
    const seed = await caseSession("approval before replanning");
    const s = await scaffoldTask(seed.db, { taskStatus: "planning", coordinatorState: "idle" });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    await seed.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.coordinator.id));
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
    await seed.db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
    await seed.db.transaction((tx) =>
      insertPendingAgentInput(
        tx,
        {
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          kind: "plan_verdict",
          refId: planId,
          notificationId: `plan-approval:${planId}`,
          payload: PLAN_APPROVED,
        },
        { emit: { kind: "plan_verdict", publication: "caller" } },
      ),
    );
    const texts: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const accepted = await acceptRuntimeCommand(...args);
      if (args[1].type === "SendInput") texts.push(args[1].text);
      return accepted;
    });
    await releaseApprovedPlan(seed.db, { taskId: s.taskId });
    await flushBackgroundWork();
    expect(texts).toEqual([PLAN_APPROVED]);
    await releaseApprovedPlan(seed.db, { taskId: s.taskId });
    expect(
      (await seed.db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (row) => row.payload.type === "SystemInput" && row.payload.kind === "plan_verdict",
      ),
    ).toHaveLength(1);
    const unrelated = ulid();
    await seed.db.insert(pendingAgentInputs).values({
      id: unrelated,
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      kind: "review_notice",
      payload: "Unrelated input",
    });
    await requestTaskReplanning(seed.db, {
      taskId: s.taskId,
      projectId: s.projectId,
      userId: s.userId,
      planId,
      commandId: ulid(),
      instructions: "Missing case",
    });
    expect(texts.filter((t) => t === PLAN_APPROVED)).toHaveLength(1);
    expect(
      await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, unrelated)),
    ).toHaveLength(1);
  });

  it.each([true, false])(
    "rechecks a cached execution session under lock with approval=%s",
    async (requirePlanApproval) => {
      const seed = await caseSession("gate seed");
      const s = await scaffoldTask(seed.db, {
        taskStatus: "planning",
        requirePlanApproval,
        coordinatorState: "idle",
      });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
      await seed.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      const stale = buildMcpSession(s, "coordinator", { requirePlanApproval });
      const holder = await caseSession("gate holder");
      const request = await caseSession("gate replan");
      const mutation = await caseSession("gate stale session");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
      const replanning = requestTaskReplanning(request.db, {
        taskId: s.taskId,
        projectId: s.projectId,
        userId: s.userId,
        planId,
        commandId: ulid(),
        instructions: "Replan",
      });
      expect(await env.waitUntilBlocked(request)).toContain(holder.pid);
      let ran = false;
      const operation = withRuntimeMcpMutationFence(mutation.db, stale, "create_todo", () => {
        ran = true;
        return Promise.resolve("admitted");
      });
      const settled = Promise.allSettled([replanning, operation]);
      expect(await env.waitUntilBlocked(mutation)).not.toHaveLength(0);
      await holder.query("COMMIT");
      const result = await settled;
      expect(result[0].status).toBe("fulfilled");
      expect(result[1].status).toBe(requirePlanApproval ? "rejected" : "fulfilled");
      expect(ran).toBe(!requirePlanApproval);
      for (const tool of ["stop_agent", "finish_assignment"] as const) {
        expect(
          await withRuntimeMcpMutationFence(mutation.db, stale, tool, () =>
            Promise.resolve("cleanup"),
          ),
        ).toBe("cleanup");
      }
    },
  );

  it("refuses Result commit after successful execution preflight and a user replan", async () => {
    const seed = await caseSession("result preflight");
    const request = await caseSession("result replan");
    const s = await scaffoldTask(seed.db, {
      taskStatus: "planning",
      coordinatorState: "idle",
      withWorker: false,
    });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
    await updateTaskPolicy(seed.db, s.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    await seed.db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, s.taskId));
    const preflight = barrier();
    const resume = barrier();
    vi.mocked(freezeResultRepositoryEvidence).mockImplementationOnce(async () => {
      preflight.release();
      await resume.wait;
      return null;
    });
    const submitting = submitResult(
      seed.db,
      {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
      },
      { commandId: ulid(), summary: "Finished", include: [] },
    );
    const outcome = Promise.allSettled([submitting]);
    await preflight.wait;
    await requestTaskReplanning(request.db, {
      taskId: s.taskId,
      projectId: s.projectId,
      userId: s.userId,
      planId,
      commandId: ulid(),
      instructions: "Missing case",
    });
    resume.release();
    const [result] = await outcome;
    expect(result.status).toBe("rejected");
    expect(
      await seed.db.select().from(resultAttempts).where(eq(resultAttempts.taskId, s.taskId)),
    ).toHaveLength(0);
  });

  it("dispatches queued planning input without retention-category filtering", async () => {
    const seed = await caseSession("queued nudge");
    const s = await scaffoldTask(seed.db, { taskStatus: "planning", coordinatorState: "idle" });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    await seed.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, s.coordinator.id));
    const origin = ulid();
    await seed.db.insert(events).values({
      id: origin,
      taskId: s.taskId,
      eventType: "SystemInput",
      source: "system",
      payload: { type: "SystemInput", kind: "run_dev_server_nudge", text: "Old review prompt" },
    });
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    await seed.db.insert(pendingAgentInputs).values([
      {
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        kind: "run_dev_server_nudge",
        triggeringEventId: origin,
        payload: "Old review prompt",
        createdAt,
      },
      {
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        kind: "incomplete_todos_nudge",
        payload: "Finish todos",
        createdAt: new Date(createdAt.getTime() + 1),
      },
      {
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        kind: "resume_continue_nudge",
        payload: "continue",
        createdAt: new Date(createdAt.getTime() + 2),
      },
    ]);
    const sent: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const accepted = await acceptRuntimeCommand(...args);
      if (args[1].type === "SendInput") sent.push(args[1].text);
      return accepted;
    });
    await dispatchPendingInputsForAgent(seed.db, s.coordinator.id);
    expect(sent).toEqual(["Old review prompt", "Finish todos", "continue"]);
    const [agent] = await seed.db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(agent?.systemInputCount).toBe(0);
  });

  it("admits one exact request and refuses the contender after the phase changes", async () => {
    const seeder = await caseSession("replanning seeder");
    const s = await scaffoldTask(seeder.db, { taskStatus: "planning", coordinatorState: "idle" });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, { taskId: s.taskId, planId, content: "Plan" });
    await seeder.db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, s.taskId));
    const holder = await caseSession("replanning holder");
    const first = await caseSession("replanning winner");
    const second = await caseSession("replanning loser");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
    const input = {
      taskId: s.taskId,
      projectId: s.projectId,
      userId: s.userId,
      planId,
      commandId: ulid(),
      instructions: "New requirements",
    };
    const winning = requestTaskReplanning(first.db, input);
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const losing = requestTaskReplanning(second.db, { ...input, commandId: ulid() });
    const settled = Promise.allSettled([winning, losing]);
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
    await holder.query("COMMIT");
    const results = await settled;
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect(await requestTaskReplanning(seeder.db, input)).toEqual(await winning);
    const rows = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM events WHERE task_id = $1 AND event_type = 'TaskReplanningRequested'",
      [s.taskId],
    );
    expect(rows[0]?.count).toBe("1");
  });

  it.each(["completion", "replanning"] as const)(
    "a coordinator todo keeps the first committed writer when %s wins the task lock",
    async (first) => {
      const seeder = await caseSession(`todo race seeder ${first}`);
      const s = await scaffoldTask(seeder.db, { taskStatus: "planning", coordinatorState: "idle" });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(seeder.db, {
        taskId: s.taskId,
        planId,
        content: "Plan",
      });
      await seeder.db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
      await seeder.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      const todoId = ulid();
      await seeder.db.insert(todos).values({
        id: todoId,
        taskId: s.taskId,
        seq: 1,
        kind: "todo",
        content: "Old plan step",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        createdByAgentId: s.coordinator.id,
      });
      const holder = await caseSession(`todo race holder ${first}`);
      const completer = await caseSession(`todo race completer ${first}`);
      const replanner = await caseSession(`todo race replanner ${first}`);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
      const complete = () =>
        mcpCompleteTodo(completer.db, buildMcpSession(s, "coordinator"), {
          id: 1,
          resolution: "done",
        });
      const replan = () =>
        requestTaskReplanning(replanner.db, {
          taskId: s.taskId,
          projectId: s.projectId,
          userId: s.userId,
          planId,
          commandId: ulid(),
          instructions: "Revise",
        });
      const [leading, leadingSession, trailing, trailingSession] =
        first === "completion"
          ? [complete, completer, replan, replanner]
          : [replan, replanner, complete, completer];
      const leadingRun = leading();
      expect(await env.waitUntilBlocked(leadingSession)).toContain(holder.pid);
      const trailingRun = trailing();
      const settled = Promise.allSettled([leadingRun, trailingRun]);
      expect(await env.waitUntilBlocked(trailingSession)).not.toHaveLength(0);
      await holder.query("COMMIT");
      const [leadingResult, trailingResult] = await settled;
      expect(leadingResult.status).toBe("fulfilled");
      const [row] = await seeder.db.select().from(todos).where(eq(todos.id, todoId));
      const [notice] = await seeder.db
        .select({ payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            like(pendingAgentInputs.notificationId, "replanning:%"),
          ),
        );
      if (first === "completion") {
        expect(trailingResult.status).toBe("fulfilled");
        expect(row).toMatchObject({ completed: true, resolution: "done" });
        expect(notice?.payload).not.toContain("cancelled");
      } else {
        expect(trailingResult.status).toBe("rejected");
        if (trailingResult.status === "rejected") {
          expect(String(trailingResult.reason)).toContain("todo already completed");
        }
        expect(row).toMatchObject({
          completed: true,
          resolution: "cancelled: The user requested a replacement Plan.",
        });
        expect(notice?.payload).toContain("1 open todo from the rejected plan was cancelled");
      }
    },
  );
  it.each(["accept", "replan"] as const)(
    "serializes review replanning when %s wins",
    async (first) => {
      const seed = await caseSession(`review seed ${first}`);
      const s = await scaffoldTask(seed.db, {
        taskStatus: "planning",
        coordinatorState: "idle",
        withWorker: false,
      });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
      await seed.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      await updateTaskPolicy(seed.db, s.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const result = await commitResultSubmission(seed.db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: ulid(), summary: "Review evidence", include: [] },
        repository: null,
      });
      const holder = await caseSession(`review holder ${first}`);
      const accepter = await caseSession(`review accept ${first}`);
      const replanner = await caseSession(`review replan ${first}`);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
      const accept = () =>
        acceptResultAttempt(accepter.db, {
          taskId: s.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          actor: { kind: "user", id: s.userId },
          decision: "accept",
          commandId: ulid(),
        });
      const replan = () =>
        requestTaskReplanning(replanner.db, {
          taskId: s.taskId,
          projectId: s.projectId,
          planId,
          userId: s.userId,
          commandId: ulid(),
          instructions: "Replace the reviewed Plan",
        });
      const [leading, leader, trailing, trailer] =
        first === "accept"
          ? [accept, accepter, replan, replanner]
          : [replan, replanner, accept, accepter];
      const firstRun = leading();
      const firstSettled = Promise.allSettled([firstRun]);
      await env.waitUntilBlocked(leader, { operation: firstRun });
      const secondRun = trailing();
      const secondSettled = Promise.allSettled([secondRun]);
      await env.waitUntilBlocked(trailer, { operation: secondRun });
      await holder.query("COMMIT");
      expect((await firstSettled)[0].status).toBe("fulfilled");
      expect((await secondSettled)[0].status).toBe("rejected");
      const [attempt] = await seed.db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt?.state).toBe(first === "accept" ? "accepted" : "changes_requested");
      const [state] = await seed.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      expect(state?.phase).toBe(first === "accept" ? "closed" : "plan");
    },
  );

  it.each(["answer", "replan"] as const)(
    "preserves the first user-question writer when %s wins",
    async (first) => {
      const seed = await caseSession(`question seed ${first}`);
      const s = await scaffoldTask(seed.db, {
        taskStatus: "planning",
        coordinatorState: "idle",
        withWorker: false,
      });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(seed.db, { taskId: s.taskId, planId, content: "Plan" });
      await seed.db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      const question = await mcpAskUser(seed.db, buildMcpSession(s, "coordinator"), {
        user: "testuser",
        questions: [{ content: "Which path?" }],
      });
      const state = await readTaskLifecycleState(seed.db, s.taskId);
      if (!state) throw new Error("missing task state for browser question");
      const command = {
        commandId: ulid(),
        action: {
          kind: "answer_question",
          ownerKind: "todo",
          ownerId: question.todoId,
          expectedRevision: state.revision,
        },
      } satisfies BrowserQuestionCommand;
      const holder = await caseSession(`question holder ${first}`);
      const answerer = await caseSession(`question answer ${first}`);
      const replanner = await caseSession(`question replan ${first}`);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
      const answer = () =>
        runBrowserQuestionAction(
          answerer.db,
          { taskId: s.taskId, todoSeq: question.id, command },
          (guard) =>
            answerQuestionAsUser(answerer.db, {
              taskId: s.taskId,
              projectId: s.projectId,
              answers: ["Use the narrow path"],
              userWire: "testuser",
              userId: s.userId,
              browserAction: { ...guard, command },
            }),
        );
      const replan = () =>
        requestTaskReplanning(replanner.db, {
          taskId: s.taskId,
          projectId: s.projectId,
          planId,
          userId: s.userId,
          commandId: ulid(),
          instructions: "Replace the Plan",
        });
      const [leading, leader, trailing, trailer] =
        first === "answer"
          ? [answer, answerer, replan, replanner]
          : [replan, replanner, answer, answerer];
      const firstRun = leading();
      const firstSettled = Promise.allSettled([firstRun]);
      await env.waitUntilBlocked(leader, { operation: firstRun });
      const secondRun = trailing();
      const secondSettled = Promise.allSettled([secondRun]);
      await env.waitUntilBlocked(trailer, { operation: secondRun });
      await holder.query("COMMIT");
      expect((await firstSettled)[0].status).toBe("fulfilled");
      expect((await secondSettled)[0].status).toBe(first === "answer" ? "fulfilled" : "rejected");
      const [todo] = await seed.db.select().from(todos).where(eq(todos.id, question.todoId));
      expect(todo?.completed).toBe(true);
      expect(todo?.resolution).toContain(first === "answer" ? "Use the narrow path" : "cancelled:");
      const notices = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            like(pendingAgentInputs.notificationId, "replanning:%"),
          ),
        );
      expect(notices).toHaveLength(1);
    },
  );
});
