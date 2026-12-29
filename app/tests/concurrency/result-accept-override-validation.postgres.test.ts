import { seedTerminalPollEvidence } from "../helpers/terminal-poll-evidence";
import { seedCompletedResultPublication } from "../helpers/completed-result-publication";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { formatTaskRef } from "@/lib/unc-ref";
import { updateTaskPolicy } from "../helpers/fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- settled race results stay untyped at the test boundary */
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { setTestDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  documentProposals,
  resultItems,
  resultAttempts,
  tasks,
  taskStates,
  todos,
  validations,
  validationRounds,
  resultMemberMergeCommands,
} from "@/server/db/schema";
import { reportFinding } from "@/server/engine/findings";
import { settleReservedMemberMerge as acceptAndMergeResult } from "../helpers/member-merge";
import { type ProviderTerminalIngressInput } from "@/server/engine/results/provider-terminal";
import {
  acceptResultAttempt,
  requestResultChangesAs,
  publishResultReviewPostcommit,
  recordResultReviewDocumentConflictAfterRollback,
  ResultDocumentProposalConflictError,
} from "@/server/engine/results/review";
import {
  acceptResultAsMemberInTransaction,
  requestResultChangesAsMemberInTransaction,
  prevalidateMemberResultChanges,
} from "@/server/engine/results/member-decision";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
} from "@/server/engine/results/review-locks";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { withResultInputInvalidationDrain } from "@/server/engine/results/input-invalidation-intents";
import { resolveTaskState } from "@/server/task-state/resolve";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { buildMcpSession } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import { deadlockCount } from "../helpers/postgres-lock-probes";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { completeValidationPass } from "@/server/engine/validation";
import { openRound } from "@/server/engine/validation-rounds";
import { sweepObsoleteValidationRounds } from "@/server/engine/validation-cancellation-repair";
import { claimDueRows, completeDueRow, defineDueClaim } from "@/server/scheduler/due-work";
import { validationRepairColumns } from "@/server/scheduler/due-work-columns";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import type { Tx } from "@/server/task-state/tx";
import { createValidatorTopology, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  barrier,
  gateBeforeCommit,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedSubmittedGoalChildResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { resultAssessmentSafetyBlocker } from "@/server/engine/results/assessment-safety";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

function expectNoDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code, error.message).not.toBe("40P01");
}

function fulfilled(result: PromiseSettledResult<unknown>): void {
  if (result.status === "rejected") throw result.reason;
}

const ACCEPT_REASON = "Validation cancelled because the Result was accepted.";

type RaceOrder = "decision first" | "validator first";
const ORDERS: RaceOrder[] = ["decision first", "validator first"];

/**
 * A member's Accept, Accept-and-merge settlement and Request changes each
 * cancel a running Result round in their own transaction. These races pin
 * that each of them and the validator's own writes (completing the last pass,
 * reporting a finding) commit in one order without a deadlock, and that the
 * final state is the one the decision rules name.
 */
describePostgres("Result decisions override running validation", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let decider: PostgresSession;
  let validator: PostgresSession;
  let holder: PostgresSession;
  let taskNumber = 34_200;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "result-accept-override-validation",
      schema: { kind: "app" },
    });
    [seed, decider, validator, holder] = await Promise.all([
      env.session("override seeder"),
      env.session("Result decider"),
      env.session("validator writer"),
      env.session("task row holder"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  });

  it.each(["submitted", "goal-child", "goal-fallback"] as const)(
    "%s fixture binds the coordinator under a validator-first sequential scan",
    async (kind) => {
      const task = await scaffoldTask(seed.db, { withWorker: false, taskStatus: "running" });
      const topology = await createValidatorTopology(seed.db, task, { count: 3 });
      // Updating an indexed column moves the visible coordinator tuple behind
      // validators in the heap. Force that heap order on this single session.
      // Earlier cases leave dead tuples whose freed slots would take the new
      // version ahead of the validators; a rewrite leaves no free slot.
      await seed.query("VACUUM FULL agents");
      await seed.db
        .update(agents)
        .set({ wireName: "coordinator_reordering" })
        .where(eq(agents.id, task.coordinator.id));
      await seed.db
        .update(agents)
        .set({ wireName: "coordinator" })
        .where(eq(agents.id, task.coordinator.id));
      await seed.query("SET enable_indexscan = off");
      await seed.query("SET enable_indexonlyscan = off");
      await seed.query("SET enable_bitmapscan = off");
      try {
        const plan = await seed.query<{ "QUERY PLAN": string }>(
          "EXPLAIN SELECT id FROM agents WHERE task_id = $1 LIMIT 1",
          [task.taskId],
        );
        expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("Seq Scan");
        // Deliberate unqualified control: prove the adverse row order, not just
        // a successful fixture on an access plan that happens to return its owner.
        const first = await seed.query<{ id: number }>(
          "SELECT id FROM agents WHERE task_id = $1 LIMIT 1",
          [task.taskId],
        );
        expect(topology.validators.map((entry) => entry.agent.id)).toContain(first[0]?.id);

        let taskId = task.taskId;
        if (kind === "goal-fallback") {
          const [goal] = await updateTaskPolicy(seed.db, task.taskId, { kind: "goal" });
          if (!goal?.remoteId || !goal.baseBranch)
            throw new Error("Goal fixture requires an exact repository pin");
          taskId = ulid();
          await createTaskWithLifecycle(seed.db, {
            task: withTaskExecutionPolicy({
              id: taskId,
              projectId: task.projectId,
              number: 2,
              slug: "fixture-child",
              title: "Child coordinator fixture",
              content: "",
              createdBy: task.userId,
              workflowId: task.workflowId,
              goalTaskId: task.taskId,
              parentTaskId: task.taskId,
              deliveryCode: "required",
              remoteId: goal.remoteId,
              baseBranch: goal.baseBranch,
            }),
            commandId: ulid(),
            ingress: "browser",
            receipt: { scope: "project", scopeId: task.projectId },
          });
          await installLegacyTaskStatusPreset(seed.db, taskId, "running");
          await createValidatorTopology(seed.db, { ...task, taskId }, { count: 3 });
        } else {
          await seed.db.insert(artifacts).values({
            seq: 1,
            id: ulid(),
            projectId: task.projectId,
            taskId,
            agentId: task.coordinator.id,
            type: "commit",
            title: "Coordinator work",
            refData: { sha: "e".repeat(40), branch: "work" },
            createdAt: sql`date_trunc('milliseconds', now()) - interval '1 second'`,
          });
        }
        const result =
          kind === "submitted"
            ? await seedSubmittedResultV2(seed.db, taskId, { attemptNumber: 3 })
            : await seedSubmittedGoalChildResult(seed.db, taskId).then((value) => ({
                attemptId: value.attempt_id,
              }));
        const [coordinator] = await seed.db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")));
        expect(coordinator?.roleId).toBe(task.coordinatorRoleId);
        if (!coordinator) throw new Error("fixture coordinator missing");
        if (kind !== "goal-fallback") expect(coordinator.id).toBe(task.coordinator.id);
        const attempts = await seed.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.taskId, taskId));
        expect(attempts).toHaveLength(kind === "submitted" ? 3 : 1);
        expect(attempts.map((attempt) => attempt.coordinatorAgentId)).toEqual(
          attempts.map(() => coordinator.id),
        );
        expect(
          await resultAssessmentSafetyBlocker(seed.db, {
            taskId,
            coordinatorAgentId: coordinator.id,
            attemptId: result.attemptId,
          }),
        ).not.toBe("worker_work_unintegrated");
      } finally {
        await seed.query("RESET enable_indexscan");
        await seed.query("RESET enable_indexonlyscan");
        await seed.query("RESET enable_bitmapscan");
      }
    },
  );

  async function openResultRound(
    task: ScaffoldResult,
    target: { resultId: string; attemptId: string },
  ) {
    const topology = await createValidatorTopology(seed.db, task, { count: 1 });
    const reviewer = topology.validators[0];
    if (!reviewer) throw new Error("validator fixture missing");
    const opened = await openRound(seed.db, {
      target: {
        kind: "result",
        taskId: task.taskId,
        resultId: target.resultId,
        attemptId: target.attemptId,
      },
      requester: { kind: "system", validatorOwnerTaskId: task.taskId },
      passes: [{ assignment: "Review while the member decides" }],
    });
    const pass = opened.validations[0];
    if (!pass?.todoId) throw new Error("validation pass missing");
    const [assigned] = await seed.db
      .select({ agent: agents })
      .from(validations)
      .innerJoin(agents, eq(agents.id, validations.validatorAgentId))
      .where(eq(validations.id, pass.validationId));
    if (!assigned) throw new Error("Missing assigned validator");
    return {
      reviewer: {
        ...reviewer,
        agent: { ...reviewer.agent, id: assigned.agent.id, wireName: assigned.agent.wireName },
      },
      roundId: opened.roundId,
      validationId: pass.validationId,
      todoId: pass.todoId,
    };
  }

  /** A submitted member-reviewed Result with one running validation pass. */
  async function runningRound() {
    taskNumber += 1;
    const task = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `override-race-${String(taskNumber)}`,
      repository: false,
    });
    const runtime = await createTestRuntime(seed.db, { accountId: task.accountId });
    await connectTestRuntime(seed.db, runtime.runtimeId);
    const result = await seedSubmittedResultV2(seed.db, task.taskId);
    const round = await openResultRound(task, result);
    return { task, result, ...round };
  }
  type Running = Awaited<ReturnType<typeof runningRound>>;

  function completePass(f: Pick<Running, "validationId" | "todoId" | "reviewer">) {
    // Completion takes the target task, then the sender agent, as the fence does.
    return completeValidationPass(validator.db, {
      validationId: f.validationId,
      todoId: f.todoId,
      summary: "Completion racing the member's decision",
      senderAgentId: f.reviewer.agent.id,
      senderWire: f.reviewer.agent.wireName,
      commandId: `completion-race:${f.validationId}`,
    });
  }

  function acceptAsMember(f: {
    task: ScaffoldResult;
    result: { resultId: string; attemptId: string };
  }) {
    return acceptResultAttempt(decider.db, {
      taskId: f.task.taskId,
      resultId: f.result.resultId,
      attemptId: f.result.attemptId,
      actor: { kind: "user", id: f.task.userId },
      decision: "accept",
      commandId: `accept-race:${f.result.attemptId}`,
    });
  }

  /**
   * Holds the task row, queues both writers behind it in `order`, then
   * releases it. Every writer takes the target task first. A writer whose
   * first transaction is its decision commits in queue order. The second waiter queues behind the holder's row
   * lock or behind the first waiter's tuple lock.
   */
  async function race(
    decide: () => Promise<unknown>,
    write: () => Promise<unknown>,
    taskId: string,
    order: RaceOrder,
  ): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]> {
    await holder.query("BEGIN");
    let open = true;
    try {
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
      let decision: Promise<[PromiseSettledResult<unknown>]>;
      let writing: Promise<[PromiseSettledResult<unknown>]>;
      if (order === "decision first") {
        decision = Promise.allSettled([decide()]);
        expect(await env.waitUntilBlocked(decider)).toContain(holder.pid);
        writing = Promise.allSettled([write()]);
        expect(await env.waitUntilBlocked(validator)).toSatisfy(
          (pids: number[]) => pids.includes(holder.pid) || pids.includes(decider.pid),
        );
      } else {
        writing = Promise.allSettled([write()]);
        expect(await env.waitUntilBlocked(validator)).toContain(holder.pid);
        decision = Promise.allSettled([decide()]);
        expect(await env.waitUntilBlocked(decider)).toSatisfy(
          (pids: number[]) => pids.includes(holder.pid) || pids.includes(validator.pid),
        );
      }
      await holder.query("COMMIT");
      open = false;
      const [[decided], [written]] = await Promise.all([decision, writing]);
      return [decided, written];
    } finally {
      if (open) await holder.query("ROLLBACK");
    }
  }

  /** The validator MCP fence's order: the session task, then the validator's own agent row. */
  function asFencedValidator<T>(f: Running, body: (tx: Tx) => Promise<T>): Promise<T> {
    return validator.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.task.taskId))
        .for("update");
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, f.reviewer.agent.id))
        .for("update");
      return body(tx);
    });
  }

  async function roundStatus(roundId: string) {
    const [row] = await env.readCommitted<{ status: string; settlement_reason: string | null }>(
      "SELECT status, settlement_reason FROM validation_rounds WHERE id = $1",
      [roundId],
    );
    return row;
  }

  async function openOrPendingFindings(attemptId: string) {
    return env.readCommitted<{ id: string }>(
      `SELECT f.id FROM validation_findings f
         JOIN validations v ON v.id = f.validation_id
        WHERE v.attempt_id = $1 AND (f.status = 'open' OR f.decision_status = 'pending')`,
      [attemptId],
    );
  }

  async function resultState(resultId: string) {
    const [row] = await env.readCommitted<{ state: string }>(
      "SELECT state FROM task_results WHERE id = $1",
      [resultId],
    );
    return row?.state;
  }

  function exactRepairClaim(roundId: string) {
    return defineDueClaim({
      ...validationRepairColumns,
      name: "obsolete-validation-round-repair",
      extraPredicate: eq(validationRounds.id, roundId),
    });
  }

  async function repairOwnership(roundId: string) {
    const [row] = await seed.db
      .select({
        status: validationRounds.status,
        dueAt: validationRounds.repairDueAt,
        token: validationRounds.repairClaimToken,
        until: validationRounds.repairClaimUntil,
      })
      .from(validationRounds)
      .where(eq(validationRounds.id, roundId));
    return row;
  }

  it("retires unleased obsolete-round demand in the accepting transaction", async () => {
    const f = await runningRound();
    expect(await repairOwnership(f.roundId)).toMatchObject({
      status: "running",
      dueAt: expect.any(Date) as unknown,
      token: null,
    });
    await acceptAsMember(f);
    expect(await repairOwnership(f.roundId)).toEqual({
      status: "cancelled",
      dueAt: null,
      token: null,
      until: null,
    });
    const [clock] = await env.readCommitted<{ now: Date }>("SELECT now()");
    await expect(
      claimDueRows(validator.db, exactRepairClaim(f.roundId), {
        now: must(clock, "database clock").now,
        limit: 1,
      }),
    ).resolves.toEqual([]);
  });

  it("preserves a repair claim that commits while acceptance waits on the round", async () => {
    const f = await runningRound();
    const [clock] = await env.readCommitted<{ now: Date }>("SELECT now()");
    const leaseReady = barrier();
    const releaseClaim = barrier();
    const claiming = validator.db.transaction(async (tx) => {
      const [row] = await claimDueRows(tx, exactRepairClaim(f.roundId), {
        now: must(clock, "database clock").now,
        limit: 1,
      });
      if (!row?.repairClaimToken) throw new Error("expected an exact repair claim");
      leaseReady.release();
      await releaseClaim.wait;
      return row;
    });
    let accepting: ReturnType<typeof acceptAsMember> | undefined;
    try {
      await Promise.race([leaseReady.wait, claiming]);
      accepting = acceptAsMember(f);
      expect(await env.waitUntilBlocked(decider)).toContain(validator.pid);
    } finally {
      releaseClaim.release();
    }
    const row = await claiming;
    await accepting;
    const token = must(row.repairClaimToken, "expected an exact repair token");
    expect(await repairOwnership(f.roundId)).toEqual({
      status: "cancelled",
      dueAt: row.repairDueAt,
      token,
      until: row.repairClaimUntil,
    });
    await expect(
      sweepObsoleteValidationRounds(validator.db, { roundId: row.id, claimToken: token }),
    ).resolves.toEqual({ repairedRoundIds: [] });
    await expect(
      completeDueRow(validator.db, { ...validationRepairColumns, id: row.id, token }),
    ).resolves.toBe(true);
    expect(await repairOwnership(f.roundId)).toEqual({
      status: "cancelled",
      dueAt: null,
      token: null,
      until: null,
    });
  });

  it("still repairs a claimed running round with an obsolete target", async () => {
    const f = await runningRound();
    await seed.db
      .update(taskStates)
      .set({ phase: "execute", assessMode: "none" })
      .where(eq(taskStates.taskId, f.task.taskId));
    const [clock] = await env.readCommitted<{ now: Date }>("SELECT now()");
    const [row] = await claimDueRows(validator.db, exactRepairClaim(f.roundId), {
      now: must(clock, "database clock").now,
      limit: 1,
    });
    if (!row?.repairClaimToken) throw new Error("expected an exact repair claim");
    const token = row.repairClaimToken;
    await expect(
      sweepObsoleteValidationRounds(validator.db, { roundId: row.id, claimToken: token }),
    ).resolves.toEqual({ repairedRoundIds: [f.roundId] });
    expect(await repairOwnership(f.roundId)).toMatchObject({ status: "cancelled", token });
    await expect(
      completeDueRow(validator.db, { ...validationRepairColumns, id: row.id, token }),
    ).resolves.toBe(true);
    expect(await repairOwnership(f.roundId)).toMatchObject({ dueAt: null, token: null });
  });

  it.each(ORDERS)("serializes a member accept with the round's settlement, %s", async (order) => {
    const f = await runningRound();
    const [accepted, completed] = await race(
      () => acceptAsMember(f),
      () => completePass(f),
      f.task.taskId,
      order,
    );
    expectNoDeadlock(completed);
    fulfilled(accepted);
    expect(await resultState(f.result.resultId)).toBe("accepted");
    const round = await roundStatus(f.roundId);
    // Deciding first cancels the round, so the completion is refused. Completing
    // first settles the round, and the accept finds nothing left to cancel.
    if (order === "decision first") {
      expect(completed.status).toBe("rejected");
      expect(round).toMatchObject({ status: "cancelled", settlement_reason: ACCEPT_REASON });
    } else {
      fulfilled(completed);
      expect(round?.status).not.toMatch(/^(running|cancelled)$/);
    }
    expect(await openOrPendingFindings(f.result.attemptId)).toEqual([]);
  });

  it.each(ORDERS)(
    "serializes a member accept with a validator's finding report, %s",
    async (order) => {
      const f = await runningRound();
      const [pass] = await env.readCommitted<{ execution_generation: number }>(
        "SELECT validator_execution_generation AS execution_generation FROM validations WHERE id = $1",
        [f.validationId],
      );
      if (!pass) throw new Error("validation pass missing");
      const binding = {
        validationId: f.validationId,
        roundId: f.roundId,
        taskId: f.task.taskId,
        planId: null,
        attemptId: f.result.attemptId,
        todoId: f.todoId,
        agentId: f.reviewer.agent.id,
        executionGeneration: pass.execution_generation,
      };
      const [accepted, reported] = await race(
        () => acceptAsMember(f),
        () =>
          asFencedValidator(f, (tx) =>
            reportFinding(tx, {
              validationId: f.validationId,
              callerAgentId: f.reviewer.agent.id,
              binding,
              commandId: `finding-race:${f.validationId}`,
              severity: "BLOCKER",
              title: "Reported while the member accepts",
            }),
          ),
        f.task.taskId,
        order,
      );
      expectNoDeadlock(reported);
      fulfilled(accepted);
      expect(await resultState(f.result.resultId)).toBe("accepted");
      expect(await roundStatus(f.roundId)).toMatchObject({
        status: "cancelled",
        settlement_reason: ACCEPT_REASON,
      });
      const findings = await env.readCommitted<{ status: string; closed_reason: string | null }>(
        "SELECT status, closed_reason FROM validation_findings WHERE validation_id = $1",
        [f.validationId],
      );
      // Reported first, the finding closes with the accept. Reported second, the
      // pass is already cancelled and the report is refused.
      expect(reported.status).toBe(order === "decision first" ? "rejected" : "fulfilled");
      expect(findings).toEqual(
        order === "decision first" ? [] : [{ status: "closed", closed_reason: "accepted" }],
      );
    },
  );

  it.each(ORDERS)("serializes Request changes with the round's settlement, %s", async (order) => {
    const f = await runningRound();
    const source = await scaffoldTask(seed.db, {
      accountId: f.task.accountId,
      userId: f.task.userId,
      withWorker: false,
    });
    const feedback = `Rework this using ${formatTaskRef(source.projectSlug, 1)} while the review runs.`;
    const [requested, completed] = await race(
      () =>
        requestResultChangesAs(decider.db, {
          taskId: f.task.taskId,
          resultId: f.result.resultId,
          attemptId: f.result.attemptId,
          actor: { kind: "user", id: f.task.userId },
          feedback,
          authorControlledFeedback: feedback,
          grantsDocuments: true,
          commandId: `changes-race:${f.result.attemptId}`,
        }),
      () => completePass(f),
      f.task.taskId,
      order,
    );
    expectNoDeadlock(completed);
    fulfilled(requested);
    const [attempt] = await env.readCommitted<{ state: string }>(
      "SELECT state FROM result_attempts WHERE id = $1",
      [f.result.attemptId],
    );
    expect(attempt?.state).toBe("changes_requested");
    const refs = await env.readCommitted<{
      retention_source_task_id: string;
      independent: boolean;
    }>(
      "SELECT retention_source_task_id, independent FROM task_attachments WHERE task_id = $1 AND kind = 'task'",
      [f.task.taskId],
    );
    expect(refs).toEqual([{ retention_source_task_id: source.taskId, independent: true }]);
    const round = await roundStatus(f.roundId);
    if (completed.status === "rejected") {
      expect(round?.status).toBe("cancelled");
    } else {
      expect(round?.status).not.toMatch(/^(running|cancelled)$/);
    }
  });

  /** A published repository Result with a member merge command left reconciling. */
  async function reconcilingMemberMerge() {
    taskNumber += 1;
    const n = taskNumber;
    const task = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber: n,
      taskSlug: `override-merge-race-${String(n)}`,
      coordinatorState: "working",
    });
    await seedVerifiedGitCoordinator(seed.db, task);
    await updateTaskPolicy(seed.db, task.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const runtime = await createTestRuntime(seed.db, {
      accountId: task.accountId,
    });
    const session = registerStubRuntimeSocket(runtime.runtimeId, [
      "pinned-merge-v1",
      "repository-bound-reads-v1",
    ]);
    await connectTestRuntime(seed.db, runtime.runtimeId, { session });
    const branch = `override-merge-race-${String(n)}`;
    const submittedHeadSha = n.toString(16).padStart(40, "1").slice(-40);
    await seed.db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, branchName: branch })
      .where(eq(agents.id, task.coordinator.id));
    await seed.db.insert(artifacts).values({
      seq: 2,
      id: ulid(),
      projectId: task.projectId,
      taskId: task.taskId,
      agentId: task.coordinator.id,
      type: "commit",
      title: "Result head",
      refData: { sha: submittedHeadSha, branch, message: "Result head" },
    });
    const attempt = await commitResultSubmission(seed.db, {
      taskId: task.taskId,
      projectId: task.projectId,
      coordinatorAgentId: task.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: `submit-${String(n)}`, summary: "Published Result", include: [] },
      repository: {
        kind: "repository_snapshot",
        branch,
        headSha: submittedHeadSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
    const [item] = await seed.db
      .select()
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, attempt.attemptId),
          eq(resultItems.registeredType, "repository_snapshot"),
        ),
      );
    if (!item) throw new Error("primary item missing");
    const publicationId = ulid();
    const providerPullRequestId = `provider-pr-${String(n)}`;
    const prNumber = 5100 + n;
    await seedCompletedResultPublication(seed.db, {
      id: publicationId,
      projectId: task.projectId,
      taskId: task.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      primaryItemId: item.id,
      provider: "github",
      providerPullRequestId,
      providerPullRequestNumber: prNumber,
      providerPullRequestUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
      baseBranch: "main",
      headBranch: branch,
      submittedHeadSha: submittedHeadSha,
      createdAt: new Date("2026-09-06T05:00:00.000Z"),
    });
    const round = await openResultRound(task, attempt);
    // The merge request goes out and its response is lost: the command stays
    // open until the provider's terminal receipt settles it.
    const providerCalls: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "ProviderOp") return acceptRuntimeCommand(...args);
      await runSendBoundary(args);
      providerCalls.push(command.op.type);
      if (command.op.type === "mergePullRequest") {
        throw new CommandAckLostError({
          runtimeId: args[0],
          commandId: args[4] ?? "member-merge",
          commandType: command.type,
          dispatchedAt: new Date(),
          message: "provider response lost after merge",
        });
      }
      if (command.op.type !== "getPullRequest")
        throw new Error(`Unexpected provider command: ${command.op.type}`);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "member-status",
        accepted: true,
        result: {
          ok: true,
          value: {
            id: providerPullRequestId,
            number: prNumber,
            state: "open",
            webUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
            sourceRepositoryId: "123",
            targetRepositoryId: "123",
            mergeable: true,
            targetBranch: "main",
            headBranch: branch,
            headSha: submittedHeadSha,
            mergeCommitSha: null,
            mergedAt: null,
          },
        },
      };
    });
    await expect(
      acceptAndMergeResult(seed.db, {
        projectId: task.projectId,
        taskId: task.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        resultPublicationId: publicationId,
        actorUserId: task.userId,
        commandId: `merge-race-${String(n)}`,
      }),
    ).rejects.toThrow("provider_merge_unresolved");
    expect(providerCalls).toEqual(["getPullRequest", "mergePullRequest"]);
    const [command] = await seed.db
      .select()
      .from(resultMemberMergeCommands)
      .where(eq(resultMemberMergeCommands.attemptId, attempt.attemptId));
    expect(command).toMatchObject({ state: "pending", providerMutationState: "ambiguous" });
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    const merged: ProviderTerminalIngressInput = {
      projectId: task.projectId,
      provider: "github",
      deliveryId: `provider-status:poll:${publicationId}`,
      payloadHash: "a".repeat(64),
      eventKind: "pull_request_merged",
      eventPayload: {
        providerPullRequestId,
        number: prNumber,
        headBranch: branch,
        terminalHeadSha: submittedHeadSha,
        mergeCommitSha: "c".repeat(40),
        occurredAt: "2026-09-06T06:00:00.000Z",
      },
    };
    const ingress = await seedTerminalPollEvidence(
      seed.db,
      task,
      merged.eventPayload,
      publicationId,
    );
    return { task, result: attempt, merged, ingress, ...round };
  }

  it.each(ORDERS)(
    "serializes the member merge settlement with the round's settlement, %s",
    async (order) => {
      const f = await reconcilingMemberMerge();
      const [settled, completed] = await race(
        () => f.ingress.ingest(decider.db, f.merged),
        () => completePass(f),
        f.task.taskId,
        order,
      );
      expectNoDeadlock(completed);
      fulfilled(settled);
      const round = await roundStatus(f.roundId);
      if (order === "decision first") {
        expect(completed.status).toBe("rejected");
        expect(round).toMatchObject({ status: "cancelled", settlement_reason: ACCEPT_REASON });
      } else {
        fulfilled(completed);
        expect(round?.status).not.toMatch(/^(running|cancelled)$/);
      }
      const [todo] = await seed.db
        .select({ completed: todos.completed })
        .from(todos)
        .where(eq(todos.id, f.todoId));
      expect(todo?.completed).toBe(true);
    },
  );
});

/** Caller-owned review transactions use the same owner prefix as cancellation. */
describePostgres("transactional member Result decision races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "member-review-transactions",
      schema: { kind: "app" },
    });
    [seed, first, second] = await Promise.all([
      env.session("member review seeder"),
      env.session("first member decision"),
      env.session("second member decision"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function reviewFixture() {
    const task = await scaffoldTask(seed.db, { withWorker: false, repository: false });
    await updateTaskPolicy(seed.db, task.taskId, { validationEffort: "off" });
    const result = await seedSubmittedResultV2(seed.db, task.taskId);
    return { task, result };
  }
  interface ReviewFixture {
    task: ScaffoldResult;
    result: { resultId: string; attemptId: string };
  }
  type Decision = "accept" | "changes_requested";

  async function reviewInput(f: ReviewFixture, decision: Decision, commandId: string) {
    const state = await resolveTaskState(seed.db, f.task.taskId);
    const action = state?.availableActions.find(
      (candidate) =>
        candidate.kind === (decision === "accept" ? "accept_deliverable" : "reject_deliverable") &&
        candidate.ownerId === f.result.attemptId,
    );
    if (!action) throw new Error("exact member Result action missing");
    return {
      taskId: f.task.taskId,
      ...f.result,
      actorUserId: f.task.userId,
      commandId,
      action: toTaskAvailableAction(action),
      feedback: "Please expand the explanation.",
    };
  }
  type ReviewInput = Awaited<ReturnType<typeof reviewInput>>;

  function decide(db: AppDb, input: ReviewInput, decision: Decision) {
    return withResultInputInvalidationDrain(db, () =>
      withNotificationPublicationTransaction(db, async (tx) => {
        const prepared = await prepareResultReviewTransaction(tx, { ...input, decision });
        await prelockResultReviewTransaction(tx, prepared);
        return decision === "accept"
          ? acceptResultAsMemberInTransaction(tx, input)
          : requestResultChangesAsMemberInTransaction(tx, input);
      }),
    );
  }

  async function decisions(attemptId: string) {
    return env.readCommitted<{
      decision: string;
      command_id: string;
      actor_user_id: string | null;
    }>("SELECT decision, command_id, actor_user_id FROM result_reviews WHERE attempt_id = $1", [
      attemptId,
    ]);
  }

  async function attemptState(attemptId: string) {
    return env.readCommitted<{ state: string }>("SELECT state FROM result_attempts WHERE id = $1", [
      attemptId,
    ]);
  }

  for (const winningDecision of ["accept", "changes_requested"] as const) {
    // The accept/accept variant has two independent command ids, not a replayed receipt.
    for (const losingDecision of winningDecision === "accept"
      ? (["accept", "changes_requested"] as const)
      : (["accept"] as const)) {
      it(`${winningDecision} commits once against a concurrent ${losingDecision}`, async () => {
        const f = await reviewFixture();
        const winnerInput = await reviewInput(f, winningDecision, `winner:${ulid()}`);
        const loserInput = await reviewInput(f, losingDecision, `loser:${ulid()}`);
        if (winningDecision === "changes_requested")
          await prevalidateMemberResultChanges(seed.db, winnerInput);
        if (losingDecision === "changes_requested")
          await prevalidateMemberResultChanges(seed.db, loserInput);
        const gate = gateBeforeCommit(first, [], "outcome");
        const winner = decide(gate.db, winnerInput, winningDecision);
        const observedWinner = Promise.allSettled([winner]);
        let loser: ReturnType<typeof decide> | undefined;
        try {
          await Promise.race([
            gate.entered,
            winner.then(() => {
              throw new Error("winner missed commit gate");
            }),
          ]);
          expect(await decisions(f.result.attemptId)).toEqual([]);
          expect(await attemptState(f.result.attemptId)).toEqual([{ state: "submitted" }]);
          loser = decide(second.db, loserInput, losingDecision);
          const both = Promise.allSettled([winner, loser]);
          expect(await env.waitUntilBlocked(second, { operation: loser })).toContain(first.pid);
          gate.release();
          const [won, lost] = await both;
          fulfilled(won);
          expectNoDeadlock(lost);
          expect(lost).toMatchObject({
            status: "rejected",
            reason: { message: "Result attempt is stale" },
          });
          expect(await decisions(f.result.attemptId)).toEqual([
            {
              decision: winningDecision,
              command_id: winnerInput.commandId,
              actor_user_id: f.task.userId,
            },
          ]);
          expect(await attemptState(f.result.attemptId)).toEqual([
            { state: winningDecision === "accept" ? "accepted" : "changes_requested" },
          ]);
          expect(
            await env.readCommitted("SELECT payload FROM pending_agent_inputs WHERE ref_id = $1", [
              f.result.attemptId,
            ]),
          ).toEqual(
            winningDecision === "changes_requested" ? [{ payload: winnerInput.feedback }] : [],
          );
          if (won.status === "fulfilled")
            await publishResultReviewPostcommit(first.db, won.value.postcommit);
        } finally {
          gate.release();
          await Promise.allSettled([winner, ...(loser ? [loser] : [])]);
          await observedWinner;
        }
      });
    }
  }

  for (const leader of ["accept", "cancel"] as const) {
    it(`member accept and task cancellation share the running-round owner prefix, ${leader} first`, async () => {
      const f = await reviewFixture();
      const runtime = await createTestRuntime(seed.db, { accountId: f.task.accountId });
      await connectTestRuntime(seed.db, runtime.runtimeId);
      await createValidatorTopology(seed.db, f.task, { count: 1 });
      const opened = await openRound(seed.db, {
        target: { kind: "result", taskId: f.task.taskId, ...f.result },
        requester: { kind: "system", validatorOwnerTaskId: f.task.taskId },
        passes: [{ assignment: "Review the member's Result" }],
      });
      const input = await reviewInput(f, "accept", `accept-cancel:${ulid()}`);
      const prepared = await prepareResultReviewTransaction(seed.db, {
        ...input,
        decision: "accept",
      });
      expect(prepared.cancellationRequest?.roundId).toBe(opened.roundId);
      const validationId = opened.validations[0]?.validationId;
      if (!validationId) throw new Error("Missing admitted validation pass");
      const [pass] = await seed.db
        .select({ agentId: validations.validatorAgentId })
        .from(validations)
        .where(eq(validations.id, validationId));
      if (!pass?.agentId) throw new Error("Missing assigned validator");
      expect(prepared.validatorAgentIds).toContain(pass.agentId);
      const beforeDeadlocks = await deadlockCount(env, [first, second]);
      const gate = gateBeforeCommit(first, [], leader === "accept" ? "outcome" : "eventId");
      const cancel = (db: AppDb) =>
        claimTaskCloseTransition(db, f.task.taskId, {
          commandId: `cancel:${f.result.attemptId}`,
          ingress: "mcp_agent",
          status: "cancelled",
          cause: "agent",
        });
      const leading = leader === "accept" ? decide(gate.db, input, "accept") : cancel(gate.db);
      const observed = Promise.allSettled([leading]);
      let trailing: Promise<unknown> | undefined;
      try {
        await Promise.race([
          gate.entered,
          leading.then(() => {
            throw new Error("terminal winner missed commit gate");
          }),
        ]);
        expect(await attemptState(f.result.attemptId)).toEqual([{ state: "submitted" }]);
        trailing = leader === "accept" ? cancel(second.db) : decide(second.db, input, "accept");
        const both = Promise.allSettled([leading, trailing]);
        expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
        gate.release();
        const settled = await both;
        for (const outcome of settled) expectNoDeadlock(outcome);
        fulfilled(settled[0]);
        if (leader === "accept") {
          expect(settled[1]).toMatchObject({ status: "fulfilled", value: null });
          expect(await attemptState(f.result.attemptId)).toEqual([{ state: "accepted" }]);
          expect(await decisions(f.result.attemptId)).toEqual([
            { decision: "accept", command_id: input.commandId, actor_user_id: f.task.userId },
          ]);
        } else {
          expect(settled[1]).toMatchObject({
            status: "rejected",
            reason: {
              name: "ResultReviewPreparationStaleError",
              message: expect.stringContaining(
                "changed while its review was being locked",
              ) as string,
            },
          });
          expect(await attemptState(f.result.attemptId)).toEqual([{ state: "cancelled" }]);
          expect(await decisions(f.result.attemptId)).toEqual([]);
        }
        expect(
          await env.readCommitted("SELECT phase, outcome FROM task_states WHERE task_id = $1", [
            f.task.taskId,
          ]),
        ).toEqual([{ phase: "closed", outcome: leader === "accept" ? "success" : "abandoned" }]);
        expect(
          await env.readCommitted("SELECT status FROM validation_rounds WHERE id = $1", [
            opened.roundId,
          ]),
        ).toEqual([{ status: "cancelled" }]);
        expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
      } finally {
        gate.release();
        await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
        await observed;
      }
    });
  }

  it("recovers two rolled-back proposal conflicts with one conflict event and one system request-changes", async () => {
    const task = await scaffoldTask(seed.db, { withWorker: false });
    await updateTaskPolicy(seed.db, task.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const actor = { projectId: task.projectId, userId: task.userId };
    const document = await createDocumentAsHuman(seed.db, actor, {
      placement: "task",
      taskId: task.taskId,
      title: "Concurrent review base",
      kind: "general",
      body: "Original base.",
      rationale: "Create a proposal base.",
    });
    const session = buildMcpSession(task, "coordinator");
    const proposal = await updateDocumentProposal(
      seed.db,
      session,
      {
        ref: document.resultRef,
        body: "Proposed content.",
        rationale: "Propose an update.",
      },
      documentProposalMutationCommand(session, "update_document", ulid()),
    );
    await saveDocumentAsHuman(seed.db, actor, {
      documentId: document.id,
      version: document.version,
      title: document.title,
      kind: document.kind,
      body: "Concurrent human content.",
      rationale: "Advance the proposal base.",
    });
    const result = await seedSubmittedResultV2(seed.db, task.taskId);
    const [source] = await seed.db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.documentId, document.id));
    if (!source) throw new Error("stale proposal fixture missing");
    await seed.db.insert(resultItems).values({
      id: ulid(),
      projectId: task.projectId,
      attemptId: result.attemptId,
      position: 0,
      registeredType: "document_proposal",
      role: "primary",
      title: source.title,
      displayMetadata: { document: proposal.result_ref },
      documentId: document.id,
      documentProposalId: source.id,
    });
    const f = { task, result };
    const a = await reviewInput(f, "accept", `conflict-a:${ulid()}`);
    const b = await reviewInput(f, "accept", `conflict-b:${ulid()}`);
    const rollbackReady = barrier();
    const allowRollback = barrier();
    const accepting = withNotificationPublicationTransaction(first.db, async (tx) => {
      try {
        await prelockResultReviewTransaction(
          tx,
          await prepareResultReviewTransaction(tx, { ...a, decision: "accept" }),
        );
        return await acceptResultAsMemberInTransaction(tx, a);
      } catch (error) {
        if (!(error instanceof ResultDocumentProposalConflictError)) throw error;
        rollbackReady.release();
        await allowRollback.wait;
        throw error;
      }
    });
    const observed = Promise.allSettled([accepting]);
    let competing: ReturnType<typeof decide> | undefined;
    let errors: ResultDocumentProposalConflictError[] = [];
    try {
      await Promise.race([
        rollbackReady.wait,
        accepting.then(() => {
          throw new Error("stale proposal was accepted");
        }),
      ]);
      competing = decide(second.db, b, "accept");
      const both = Promise.allSettled([accepting, competing]);
      expect(await env.waitUntilBlocked(second, { operation: competing })).toContain(first.pid);
      allowRollback.release();
      const results = await both;
      errors = results.map((outcome) => {
        if (
          outcome.status !== "rejected" ||
          !(outcome.reason instanceof ResultDocumentProposalConflictError)
        )
          throw new Error("expected a rolled-back document proposal conflict", { cause: outcome });
        return outcome.reason;
      });
    } finally {
      allowRollback.release();
      await Promise.allSettled([accepting, ...(competing ? [competing] : [])]);
      await observed;
    }
    expect(await decisions(result.attemptId)).toEqual([]);
    expect(await attemptState(result.attemptId)).toEqual([{ state: "submitted" }]);
    const [errorA, errorB] = errors;
    if (!errorA || !errorB) throw new Error("both acceptance conflicts are required");
    expect(errorA.conflict).toEqual(errorB.conflict);
    expect(
      await env.readCommitted("SELECT state FROM document_proposals WHERE id = $1", [
        errorA.conflict.proposalId,
      ]),
    ).toEqual([{ state: "pending" }]);
    const gate = gateBeforeCommit(first);
    const recovering = recordResultReviewDocumentConflictAfterRollback(gate.db, errorA);
    const observedRecovery = Promise.allSettled([recovering]);
    let duplicate: Promise<void> | undefined;
    try {
      await Promise.race([
        gate.entered,
        recovering.then(() => {
          throw new Error("conflict recovery missed commit gate");
        }),
      ]);
      duplicate = recordResultReviewDocumentConflictAfterRollback(second.db, errorB);
      const both = Promise.allSettled([recovering, duplicate]);
      expect(await env.waitUntilBlocked(second, { operation: duplicate })).toContain(first.pid);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'ResultDocumentProposalConflict'",
          [task.taskId],
        ),
      ).toEqual([]);
      gate.release();
      for (const outcome of await both) fulfilled(outcome);
      expect(
        await env.readCommitted(
          "SELECT state, applied_revision_id FROM document_proposals WHERE id = $1",
          [errorA.conflict.proposalId],
        ),
      ).toEqual([{ state: "conflicted", applied_revision_id: null }]);
      expect(
        await env.readCommitted(
          "SELECT event_type FROM events WHERE task_id = $1 AND event_type = 'ResultDocumentProposalConflict'",
          [task.taskId],
        ),
      ).toEqual([{ event_type: "ResultDocumentProposalConflict" }]);
      expect(await decisions(result.attemptId)).toEqual([
        {
          decision: "changes_requested",
          actor_user_id: null,
          command_id: `result-document-base-conflict:${result.attemptId}:${errorA.conflict.proposalId}`,
        },
      ]);
      expect(await attemptState(result.attemptId)).toEqual([{ state: "changes_requested" }]);
      expect(
        await env.readCommitted(
          "SELECT event_type FROM events WHERE task_id = $1 AND event_type = 'ResultChangesRequested'",
          [task.taskId],
        ),
      ).toEqual([{ event_type: "ResultChangesRequested" }]);
      expect(
        await env.readCommitted("SELECT ref_id FROM pending_agent_inputs WHERE ref_id = $1", [
          result.attemptId,
        ]),
      ).toEqual([{ ref_id: result.attemptId }]);
    } finally {
      gate.release();
      await Promise.allSettled([recovering, ...(duplicate ? [duplicate] : [])]);
      await observedRecovery;
    }
  });
});
