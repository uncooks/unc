import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  resultAttempts,
  runtimes,
  todos,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { invalidateChangedFrozenResultInputs } from "@/server/engine/results/invalidation";
import { completeValidationPass } from "@/server/engine/validation";
import { openRound } from "@/server/engine/validation-rounds";
import { runValidationCancellation } from "../helpers/validation-cancellation";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

function rejectedError<T>(outcome: PromiseSettledResult<T> | undefined): Error {
  if (outcome?.status !== "rejected" || !(outcome.reason instanceof Error)) {
    throw new Error("expected a rejected Error outcome");
  }
  return outcome.reason;
}

describePostgres("Result invalidation and validator retry races", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 84_000;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "result_invalidation_validation",
      schema: { kind: "app" },
    });
    seeder = await env.session("result invalidation seeder");
  }, 180_000);

  beforeEach(() => {
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  });

  afterAll(async () => {
    await env.destroy();
  });

  async function fixture() {
    taskNumber += 1;
    const task = await scaffoldTask(seeder.db, {
      taskNumber,
      taskSlug: `result-invalidation-race-${String(taskNumber)}`,
    });
    const topology = await createValidatorTopology(seeder.db, task, {
      freezeExecution: true,
      count: 1,
      executionGenerations: [5],
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator fixture missing");
    const result = await seedSubmittedResultV2(seeder.db, task.taskId);
    const opened = await openRound(seeder.db, {
      target: { kind: "result", taskId: task.taskId, ...result },
      requester: { kind: "system", validatorOwnerTaskId: task.taskId },
      passes: [{ assignment: "Review while the Result can become stale" }],
    });
    const pass = opened.validations[0];
    if (!pass?.todoId) throw new Error("validation pass missing");
    return { task, validator, result, opened, pass: { ...pass, todoId: pass.todoId } };
  }

  it("serializes frozen-input invalidation ahead of a stale validator completion", async () => {
    const value = await fixture();
    const [attempt] = await seeder.db
      .select({ submittedAt: resultAttempts.submittedAt })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, value.result.attemptId));
    if (!attempt) throw new Error("Result attempt missing");
    await seeder.db.insert(artifacts).values({
      seq: 1,
      id: ulid(),
      projectId: value.task.projectId,
      taskId: value.task.taskId,
      type: "file",
      title: "Newer output",
      refData: { filename: "newer-output" },
      createdAt: new Date(attempt.submittedAt.getTime() + 1_000),
    });

    const holder = await env.session("invalidation task holder");
    const invalidator = await env.session("Result invalidator");
    const completer = await env.session("validation completer");
    let holderOpen = true;
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [value.task.taskId]);
    const invalidation = invalidateChangedFrozenResultInputs(invalidator.db, {
      taskId: value.task.taskId,
      attemptId: value.result.attemptId,
    });
    const invalidationOutcome = Promise.allSettled([invalidation]);
    let completionOutcome:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof completeValidationPass>>>[]>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(invalidator)).toContain(holder.pid);
      const completion = completeValidationPass(completer.db, {
        validationId: value.pass.validationId,
        todoId: value.pass.todoId,
        summary: "Completion racing invalidation",
        senderAgentId: value.validator.agent.id,
        senderWire: value.validator.agent.wireName,
        commandId: `completion-racing-invalidation:${value.pass.validationId}`,
      });
      completionOutcome = Promise.allSettled([completion]);
      expect(await env.waitUntilBlocked(completer)).not.toHaveLength(0);
      await holder.query("COMMIT");
      holderOpen = false;

      expect((await invalidationOutcome)[0]).toEqual({ status: "fulfilled", value: true });
      expect(rejectedError((await completionOutcome)[0]).message).toMatch(
        /already cancelled|no longer open/,
      );
      expect(
        (
          await seeder.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, value.result.attemptId))
        )[0],
      ).toMatchObject({ state: "invalidated" });
      expect(
        (
          await seeder.db
            .select()
            .from(validationRounds)
            .where(eq(validationRounds.id, value.opened.roundId))
        )[0],
      ).toMatchObject({ status: "cancelled" });
      expect(
        (
          await seeder.db
            .select()
            .from(validations)
            .where(eq(validations.id, value.pass.validationId))
        )[0],
      ).toMatchObject({ status: "cancelled", reservedRuntimeId: null });
      expect(
        (await seeder.db.select().from(todos).where(eq(todos.id, value.pass.todoId)))[0],
      ).toMatchObject({ completed: true });
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await invalidationOutcome;
      if (completionOutcome) await completionOutcome;
    }
  });

  it("keeps cancellation authoritative when a scheduled retry already selected the validator", async () => {
    const value = await fixture();
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: value.task.accountId,
    });
    await seeder.db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
    await seeder.db
      .update(agents)
      .set({
        runtimeId,
        state: "unknown",
        pid: null,
        executionGeneration: 5,
        turnIncarnationId: crypto.randomUUID(),
        retryNotBefore: new Date(Date.now() - 60_000),
        retryReason: "overloaded",
      })
      .where(eq(agents.id, value.validator.agent.id));

    const retry = await env.session("scheduled validator retry");
    const canceller = await env.session("validation canceller");
    const selected = barrier();
    const allowRetry = barrier();
    const resumption = resumeRetryParkedAgent(retry.db, {
      agentId: value.validator.agent.id,
      testHooks: {
        afterSelection: async () => {
          selected.release();
          await allowRetry.wait;
        },
      },
    });
    const resumptionOutcome = Promise.allSettled([resumption]);
    try {
      const selectedBeforeSettlement = await Promise.race([
        selected.wait.then(() => true),
        resumptionOutcome.then(() => false),
      ]);
      if (!selectedBeforeSettlement) {
        const outcome = (await resumptionOutcome)[0];
        if (outcome.status === "rejected") throw rejectedError(outcome);
        throw new Error("validator retry settled before the selection barrier");
      }
      await runValidationCancellation(canceller.db, {
        roundId: value.opened.roundId,
        target: {
          kind: "result",
          taskId: value.task.taskId,
          resultId: value.result.resultId,
          attemptId: value.result.attemptId,
        },
        policy: "standalone_exact_round",
        reason: "Cancellation won the scheduled retry race.",
        replay: {
          commandId: `cancel-scheduled-retry:${value.opened.roundId}`,
          requestHash: "a".repeat(64),
        },
      });
      allowRetry.release();
      expect((await resumptionOutcome)[0]).toEqual({
        status: "fulfilled",
        value: undefined,
      });

      const [agent] = await seeder.db
        .select()
        .from(agents)
        .where(eq(agents.id, value.validator.agent.id));
      expect(agent).toMatchObject({
        executionGeneration: 5,
        validatorRecycleStopConfirmedAt: null,
      });
      expect(agent?.validatorRecycleToken).not.toBeNull();
      expect(
        (
          await seeder.db
            .select()
            .from(validations)
            .where(eq(validations.id, value.pass.validationId))
        )[0],
      ).toMatchObject({ status: "cancelled", validatorExecutionGeneration: 5 });
      expect(
        await seeder.db
          .select()
          .from(validations)
          .where(
            and(
              eq(validations.validatorAgentId, value.validator.agent.id),
              eq(validations.status, "running"),
            ),
          ),
      ).toHaveLength(0);
    } finally {
      allowRetry.release();
      await resumptionOutcome;
    }
  });
});
