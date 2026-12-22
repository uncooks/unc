import { fixtureExecution } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  artifacts,
  pendingAgentInputs,
  resultAttempts,
  taskResults,
  validationRounds,
} from "@/server/db/schema";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { maybeNotifyGoalieOfResultAttempt } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createValidatorTopology, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSubmittedGoalChildResult } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeFixture = currentRuntimeConnectionMock(runtimeConnection);
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation(
    runtimeFixture.authorityForRuntime,
  );
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
  runtimeCommand.mockReset().mockImplementation(async (...args) => {
    await runSendBoundary(args);
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "goal-notice",
      accepted: true,
    };
  });
});

function roleSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

async function setupGoalWithChild(
  db: TestDb,
  options: { childWorker?: boolean } = {},
): Promise<{ goal: ScaffoldResult; child: ScaffoldResult }> {
  const goal = await scaffoldTask(db, {
    withWorker: false,
    taskNumber: 1,
    taskSlug: "notice-goal",
    coordinatorState: "working",
  });
  await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
  const child = await scaffoldTask(db, {
    accountId: goal.accountId,
    userId: goal.userId,
    withWorker: options.childWorker ?? false,
    taskNumber: 2,
    taskSlug: "notice-child",
    coordinatorState: "working",
    workerState: "working",
  });
  await updateTaskPolicy(db, child.taskId, {
    projectId: goal.projectId,
    goalTaskId: goal.taskId,
    relatedTaskId: goal.taskId,
    validationEffort: "off",
  });
  child.projectId = goal.projectId;
  await db
    .update(agents)
    .set(await fixtureExecution(db, child.taskId))
    .where(eq(agents.id, child.coordinator.id));
  return { goal, child };
}

describe("unified goal Result delivery", () => {
  it("deduplicates a live Result notice and suppresses it after consumption", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: goal.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId, pid: 42, turnIncarnationId: incarnation, turnEpoch: 0 })
        .where(eq(agents.id, goal.coordinator.id));
      const submitted = await seedSubmittedGoalChildResult(db, child.taskId);

      await expect(
        maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attempt_id,
        }),
      ).resolves.toBe("deferred");
      const [notice] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${submitted.attempt_id}`));
      expect(notice?.deliveryAttemptId).not.toBeNull();
      await expect(
        maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attempt_id,
        }),
      ).resolves.toBe("deferred");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `goal-result-review:${submitted.attempt_id}`),
          ),
      ).toHaveLength(1);
      if (!notice?.deliveryAttemptId) throw new Error("goal Result notice was not claimed");
      await expect(
        consumeDeliveredInput(db, {
          agentId: goal.coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          deliveryAttemptId: notice.deliveryAttemptId,
        }),
      ).resolves.toBe(true);

      await expect(
        maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attempt_id,
        }),
      ).resolves.toBe("deferred");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `goal-result-review:${submitted.attempt_id}`),
          ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for worker exit and invalidates a Result snapshot overtaken by worker work", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db, { childWorker: true });
      if (!child.worker) throw new Error("worker fixture missing");
      await db.insert(artifacts).values({
        seq: 1,
        id: crypto.randomUUID(),
        taskId: child.taskId,
        projectId: goal.projectId,
        agentId: child.coordinator.id,
        type: "commit",
        title: "Submitted child head",
        createdAt: new Date("2026-09-01T12:00:00.000Z"),
        refData: { sha: "a".repeat(40), branch: "b1" },
      });
      const submitted = await commitResultSubmission(db, {
        taskId: child.taskId,
        projectId: goal.projectId,
        coordinatorAgentId: child.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: "worker-exit-submit", summary: "Child Result", include: [] },
        repository: {
          kind: "goal_child_snapshot",
          branch: "b1",
          headSha: "a".repeat(40),
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { source: "test" },
        },
      });
      await db
        .update(agents)
        .set({ shutdownRequestedAt: new Date() })
        .where(eq(agents.id, child.worker.id));

      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attemptId,
        }),
      ).toBe("deferred");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `goal-result-review:${submitted.attemptId}`),
          ),
      ).toEqual([]);
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId)),
      ).toEqual([{ state: "submitted" }]);

      await db.insert(artifacts).values({
        seq: 2,
        id: crypto.randomUUID(),
        taskId: child.taskId,
        projectId: goal.projectId,
        agentId: child.worker.id,
        type: "commit",
        title: "Late worker head",
        createdAt: new Date("2030-09-01T12:01:00.000Z"),
        refData: { sha: "b".repeat(40), branch: "worker" },
      });
      expect(
        await maybeNotifyGoalieOfResultAttempt(db, {
          taskId: child.taskId,
          attemptId: submitted.attemptId,
        }),
      ).toBe("not_applicable");
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId)),
      ).toEqual([{ state: "invalidated" }]);
      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, submitted.resultId)),
      ).toEqual([{ state: "open" }]);
      expect((await resolveTaskState(db, child.taskId))?.phase).toBe("execute");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `goal-result-review:${submitted.attemptId}`),
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not recreate a confirmed settlement delivery after its input row is deleted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { goal, child } = await setupGoalWithChild(db);
      const topology = await createValidatorTopology(db, goal, { freezeExecution: true, count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: goal.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: 0,
          turnIncarnationId: incarnation,
          turnEpoch: 0,
        })
        .where(eq(agents.id, goal.coordinator.id));
      const result = await seedSubmittedGoalChildResult(db, child.taskId);
      await maybeNotifyGoalieOfResultAttempt(db, {
        taskId: child.taskId,
        attemptId: result.attempt_id,
      });
      const [initial] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${result.attempt_id}`));
      if (!initial?.deliveryAttemptId) throw new Error("initial review notice was not claimed");
      expect(
        await consumeDeliveredInput(db, {
          agentId: goal.coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          deliveryAttemptId: initial.deliveryAttemptId,
        }),
      ).toBe(true);
      const opened = await openRound(db, {
        target: {
          kind: "result",
          taskId: child.taskId,
          resultId: result.result_id,
          attemptId: result.attempt_id,
        },
        requester: {
          kind: "goalie",
          validatorOwnerTaskId: goal.taskId,
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
        },
        passes: [
          {
            roleSlug: roleSlug(validator.roleName),
            assignment: "Review the child Result",
          },
        ],
      });
      const validationId = opened.validations[0]?.validationId;
      if (!validationId) throw new Error("validation fixture missing");
      vi.mocked(sendRuntimeCommand).mockClear();
      expect(
        await settleRoundIfTerminal(db, {
          validationId,
          status: "completed",
          summary: "Result is ready for the goalie",
        }),
      ).toMatchObject({ roundId: opened.roundId, settled: true });
      const [settledRound] = await db
        .select({ noticeSentAt: validationRounds.noticeSentAt })
        .from(validationRounds)
        .where(eq(validationRounds.id, opened.roundId));
      expect(settledRound?.noticeSentAt).toBeInstanceOf(Date);

      await maybeNotifyGoalieOfResultAttempt(db, {
        taskId: child.taskId,
        attemptId: result.attempt_id,
      });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.sourceChildTaskId, child.taskId)),
      ).toEqual([]);
      const notificationId = `validation-round:${opened.roundId}:settlement`;
      expect(
        await db
          .select({ notificationId: pendingAgentInputs.notificationId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, notificationId)),
      ).toEqual([{ notificationId }]);
      // Settlement drains the notice to the live goalie after commit. The
      // child's settled attempt also owes the goalie its review notice.
      const [claimed] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, notificationId));
      expect(claimed).toMatchObject({
        notificationId,
        targetAgentId: goal.coordinator.id,
        sentSpawnIncarnationId: incarnation,
      });
      expect(claimed?.dispatchClaimedAt).toBeInstanceOf(Date);
      const settlementSends = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) =>
            command.type === "SendInput" &&
            command.deliveryAttemptId === claimed?.deliveryAttemptId,
        );
      expect(settlementSends).toHaveLength(1);
      if (!claimed?.deliveryAttemptId || !claimed.sentSpawnIncarnationId) {
        throw new Error("settlement notice was not claimed");
      }
      await expect(
        consumeDeliveredInput(db, {
          agentId: goal.coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId: claimed.sentSpawnIncarnationId,
          deliveryAttemptId: claimed.deliveryAttemptId,
        }),
      ).resolves.toBe(true);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, notificationId)),
      ).toEqual([]);
      const sendsBeforeReplay = vi.mocked(sendRuntimeCommand).mock.calls.length;
      expect(
        await settleRoundIfTerminal(db, {
          validationId,
          status: "completed",
          summary: "Result is ready for the goalie",
        }),
      ).toMatchObject({ roundId: opened.roundId, settled: true });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(sendsBeforeReplay);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, notificationId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
