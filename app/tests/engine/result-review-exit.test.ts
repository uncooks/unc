import { seedVerifiedGitAgents } from "../helpers/verified-git-execution";
import { flushBackgroundWork } from "@/server/engine/background";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  resultAttempts,
  resultReviews,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { deliverOrQueueToAgent, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import { mcpAssign } from "@/server/engine/todo-create";
import { deferPendingInputDrain } from "@/server/task-state/effects/deferred-dispatch";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { formatResultReviewExitedMessage } from "@/server/engine/messages";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { openRound } from "@/server/engine/validation-rounds";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  updateTaskPolicy,
  seedCoveringUserChat,
} from "../helpers/fixtures";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import {
  acceptResultAsMemberInTransaction,
  requestResultChangesAsMemberInTransaction,
  prevalidateMemberResultChanges,
} from "@/server/engine/results/member-decision";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
} from "@/server/engine/results/review-locks";
import { publishResultReviewPostcommit } from "@/server/engine/results/review";
import { withResultInputInvalidationDrain } from "@/server/engine/results/input-invalidation-intents";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

/** The coordinator note a chat carries while a Result attempt owns review. */
const RESULT_REVIEW_NOTE_TEXT = "This message did not reopen execution";

vi.mock("@/server/engine/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/delivery")>();
  return {
    ...actual,
    dispatchPendingInputsForAgent: vi.fn(actual.dispatchPendingInputsForAgent),
  };
});

vi.mock("@/server/task-state/effects/deferred-dispatch", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/task-state/effects/deferred-dispatch")>();
  return { ...actual, deferPendingInputDrain: vi.fn(actual.deferPendingInputDrain) };
});

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(dispatchPendingInputsForAgent).mockClear();
  vi.mocked(deferPendingInputDrain).mockClear();
});

class RolledBack extends Error {}

function roleSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function reviewFixture() {
  const database = await createTestDatabase();
  const s = await scaffoldTask(database.db);
  const topology = await createValidatorTopology(database.db, s, {
    count: 1,
    executionGenerations: [2],
  });
  await seedVerifiedGitAgents(database.db, s, [
    s.coordinator.id,
    ...topology.validators.map(({ agent }) => agent.id),
  ]);
  const result = await seedSubmittedResultV2(database.db, s.taskId, { summary: "Ready" });
  return { ...database, s, topology, result };
}

async function queuedFor(value: Awaited<ReturnType<typeof reviewFixture>>) {
  const rows = await value.db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, value.s.coordinator.id))
    .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
  return rows.map((row) => row.notificationId);
}

async function attemptState(value: Awaited<ReturnType<typeof reviewFixture>>) {
  const [attempt] = await value.db
    .select({ state: resultAttempts.state })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, value.result.attemptId));
  return attempt?.state;
}

/** Retire the scaffold worker so a new assignment revives it in the todo transaction. */
async function retireWorker(value: Awaited<ReturnType<typeof reviewFixture>>) {
  const worker = value.s.worker;
  if (!worker) throw new Error("scaffold worker missing");
  const { runtimeId } = await createTestRuntime(value.db, {
    accountId: value.s.accountId,
  });
  await value.db
    .update(agents)
    .set({
      runtimeId,
      state: "unknown",
      pid: null,
      intentionalStopAt: new Date(),
      stopReason: RETIRED_STOP_REASON,
    })
    .where(eq(agents.id, worker.id));
  return worker;
}

function composerCaller(value: Awaited<ReturnType<typeof reviewFixture>>) {
  return taskOrchestrationRouter.createCaller({
    db: value.db,
    session: {
      session: {
        id: "sess-test",
        userId: value.s.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: value.s.accountId,
      },
      user: {
        id: value.s.userId,
        name: "testuser",
        email: "u@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  });
}

/** Input that starts work, so it leaves Result review. */
async function resumingInput(value: Awaited<ReturnType<typeof reviewFixture>>, text: string) {
  return deliverOrQueueToAgent(value.db, {
    kind: "user_chat",
    taskId: value.s.taskId,
    targetAgentId: value.s.coordinator.id,
    payload: text,
    interruptAfterInput: false,
    notificationId: `chat:${text}`,
    triggeringEventId: await seedCoveringUserChat(value.db, value.s.taskId, text),
    recordSystemInput: false,
    assessmentIntent: "resume",
  });
}

async function chat(value: Awaited<ReturnType<typeof reviewFixture>>, text: string) {
  return deliverOrQueueToAgent(value.db, {
    kind: "user_chat",
    taskId: value.s.taskId,
    targetAgentId: value.s.coordinator.id,
    payload: text,
    interruptAfterInput: false,
    notificationId: `chat:${text}`,
    triggeringEventId: await seedCoveringUserChat(value.db, value.s.taskId, text),
    recordSystemInput: false,
  });
}

async function answer(
  value: Awaited<ReturnType<typeof reviewFixture>>,
  text: string,
  sender: { userId: string } | { agentId: number },
) {
  return deliverOrQueueToAgent(value.db, {
    taskId: value.s.taskId,
    targetAgentId: value.s.coordinator.id,
    payload: text,
    interruptAfterInput: false,
    notificationId: `answer:${text}`,
    kind: "question_answered",
    sender,
  });
}

async function openResultRound(value: Awaited<ReturnType<typeof reviewFixture>>) {
  const validator = value.topology.validators[0];
  if (!validator) throw new Error("validator fixture missing");
  return openRound(value.db, {
    target: {
      kind: "result",
      taskId: value.s.taskId,
      resultId: value.result.resultId,
      attemptId: value.result.attemptId,
    },
    requester: { kind: "system", validatorOwnerTaskId: value.s.taskId },
    passes: [{ roleSlug: roleSlug(validator.roleName), assignment: "Review the Result" }],
  });
}

/** Review, attempt and round are exactly as the submission left them. */
async function expectReviewKept(
  value: Awaited<ReturnType<typeof reviewFixture>>,
  roundId: string,
): Promise<void> {
  expect(await attemptState(value)).toBe("submitted");
  expect(await resolveTaskState(value.db, value.s.taskId)).toMatchObject({
    phase: "assess",
    deliverableReviewOwner: { kind: "result_attempt", id: value.result.attemptId },
    activeResultValidationRoundId: roundId,
  });
  const [round] = await value.db
    .select({ status: validationRounds.status })
    .from(validationRounds)
    .where(eq(validationRounds.id, roundId));
  expect(round?.status).toBe("running");
  const lifecycle = await value.db
    .select({ type: events.eventType })
    .from(events)
    .where(and(eq(events.taskId, value.s.taskId), eq(events.lifecycleSubjectKind, "task")));
  expect(lifecycle.map((row) => row.type)).not.toContain("ResultInvalidated");
  expect(lifecycle.map((row) => row.type)).not.toContain("TaskResumed");
  expect(await queuedFor(value)).not.toContain(`result-review-exit:${value.result.attemptId}`);
}

describe("leaving Result review", () => {
  it("closes the submitted attempt with the resuming input in one exit", async () => {
    const value = await reviewFixture();
    try {
      expect(await resolveTaskState(value.db, value.s.taskId)).toMatchObject({
        phase: "assess",
        deliverableReviewOwner: { kind: "result_attempt", id: value.result.attemptId },
      });

      await resumingInput(value, "one more thing");

      const [attempt] = await value.db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, value.result.attemptId));
      expect(attempt?.state).toBe("invalidated");
      expect(await resolveTaskState(value.db, value.s.taskId)).toMatchObject({
        phase: "execute",
        deliverableReviewOwner: null,
      });
      const lifecycle = await value.db
        .select({ type: events.eventType })
        .from(events)
        .where(and(eq(events.taskId, value.s.taskId), eq(events.lifecycleSubjectKind, "task")));
      expect(lifecycle.map((row) => row.type)).toContain("ResultInvalidated");
      expect(lifecycle.map((row) => row.type)).not.toContain("TaskResumed");

      const queued = await value.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, value.s.coordinator.id))
        .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
      expect(queued.map((row) => row.notificationId)).toEqual([
        `result-review-exit:${value.result.attemptId}`,
        "chat:one more thing",
      ]);
      expect(queued[0]?.payload).toBe(formatResultReviewExitedMessage({ goal: false }));
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("cancels the attempt's running validation round in the same exit", async () => {
    const value = await reviewFixture();
    try {
      const opened = await openResultRound(value);

      await resumingInput(value, "during validation");

      const [round] = await value.db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, opened.roundId));
      expect(round?.status).not.toBe("running");
      const passes = await value.db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.roundId, opened.roundId));
      expect(passes.length).toBeGreaterThan(0);
      expect(passes.every((pass) => pass.status === "cancelled")).toBe(true);
      expect(await resolveTaskState(value.db, value.s.taskId)).toMatchObject({
        phase: "execute",
        activeResultValidationRoundId: null,
      });
      const [attempt] = await value.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, value.result.attemptId));
      expect(attempt?.state).toBe("invalidated");
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("accepts an unchanged resubmission after the exit", async () => {
    const value = await reviewFixture();
    try {
      const runtime = await createTestRuntime(value.db, {
        accountId: value.s.accountId,
      });
      const branch = "review-exit-resubmission";
      const headSha = "7".repeat(40);
      await value.db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, branchName: branch })
        .where(eq(agents.id, value.s.coordinator.id));
      await value.db.insert(artifacts).values({
        seq: 1,
        id: ulid(),
        projectId: value.s.projectId,
        taskId: value.s.taskId,
        agentId: value.s.coordinator.id,
        type: "commit",
        title: "Result head",
        refData: { sha: headSha, branch, message: "Result head" },
      });
      await resumingInput(value, "looks fine actually");
      const [coordinator] = await value.db
        .select()
        .from(agents)
        .where(eq(agents.id, value.s.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing");

      const resubmitted = await commitResultSubmission(value.db, {
        taskId: value.s.taskId,
        projectId: value.s.projectId,
        coordinatorAgentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
        expectedCycle: 1,
        request: { commandId: "resubmit-unchanged", summary: "Ready", include: [] },
        repository: {
          kind: "repository_snapshot",
          branch,
          headSha,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { state: "open" },
        },
      });

      expect(resubmitted.attemptNumber).toBe(2);
      expect(await resolveTaskState(value.db, value.s.taskId)).toMatchObject({
        phase: "assess",
        deliverableReviewOwner: { kind: "result_attempt", id: resubmitted.attemptId },
      });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("an agent's answer still leaves review", async () => {
    const value = await reviewFixture();
    try {
      const worker = value.s.worker;
      if (!worker) throw new Error("scaffold worker missing");
      await answer(value, "worker answer", { agentId: worker.id });

      expect(await attemptState(value)).toBe("invalidated");
      expect(await resolveTaskState(value.db, value.s.taskId)).toMatchObject({ phase: "execute" });
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("leaves no notice behind when a fenced todo revival rolls back", async () => {
    const value = await reviewFixture();
    try {
      const worker = await retireWorker(value);
      const session = buildMcpSession(value.s, "coordinator");

      await expect(
        withDeferredSpawnDispatch(value.db, () =>
          value.db.transaction(async (tx) => {
            await mcpAssign(tx as never, session, {
              agent_id: worker.wireName,
              content: "pick it back up",
            });
            expect(vi.mocked(dispatchPendingInputsForAgent)).not.toHaveBeenCalledWith(
              expect.anything(),
              value.s.coordinator.id,
            );
            throw new RolledBack();
          }),
        ),
      ).rejects.toBeInstanceOf(RolledBack);

      expect(vi.mocked(dispatchPendingInputsForAgent)).not.toHaveBeenCalledWith(
        expect.anything(),
        value.s.coordinator.id,
      );
      expect(await attemptState(value)).toBe("submitted");
      expect(await queuedFor(value)).toEqual([]);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("drains the notice of a fenced todo revival only after the fence commits", async () => {
    const value = await reviewFixture();
    try {
      const worker = await retireWorker(value);
      const session = buildMcpSession(value.s, "coordinator");

      await withDeferredSpawnDispatch(value.db, () =>
        value.db.transaction(async (tx) => {
          await mcpAssign(tx as never, session, {
            agent_id: worker.wireName,
            content: "pick it back up",
          });
          expect(vi.mocked(dispatchPendingInputsForAgent)).not.toHaveBeenCalledWith(
            expect.anything(),
            value.s.coordinator.id,
          );
        }),
      );

      await flushBackgroundWork();
      expect(await attemptState(value)).toBe("invalidated");
      expect(await queuedFor(value)).toContain(`result-review-exit:${value.result.attemptId}`);
      // The fence's post-commit drain owns the coordinator.
      const deferred = vi.mocked(deferPendingInputDrain).mock;
      const index = deferred.calls.findIndex(([agentId]) => agentId === value.s.coordinator.id);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(deferred.results[index]?.value).toBe(true);
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
});

describe("talking to the coordinator during Result review", () => {
  it("a composer question keeps the review, its validation round and the attempt", async () => {
    const value = await reviewFixture();
    try {
      const opened = await openResultRound(value);
      await composerCaller(value).sendCoordinatorInput({
        commandId: ulid(),
        projectId: value.s.projectId,
        taskId: value.s.taskId,
        text: "why this approach?",
      });
      await flushBackgroundWork();

      await expectReviewKept(value, opened.roundId);
      const [row] = await value.db
        .select({ payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, value.s.coordinator.id));
      expect(row?.payload).toContain(RESULT_REVIEW_NOTE_TEXT);
      expect(row?.payload).toContain("why this approach?");
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("a delivered chat keeps the review", async () => {
    const value = await reviewFixture();
    try {
      const opened = await openResultRound(value);
      await chat(value, "just asking");

      await expectReviewKept(value, opened.roundId);
      expect(await queuedFor(value)).toContain("chat:just asking");
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });

  it("a person's answer keeps the review", async () => {
    const value = await reviewFixture();
    try {
      const opened = await openResultRound(value);
      await answer(value, "user answer", { userId: value.s.userId });

      await expectReviewKept(value, opened.roundId);
      expect(await queuedFor(value)).toContain("answer:user answer");
    } finally {
      await destroyTestDatabase(value.pglite);
    }
  });
});

describe("transactional member Result decisions", () => {
  for (const decision of ["accept", "changes_requested"] as const) {
    it(`${decision} reuses caller prelocks, returns postcommit work, and replays without collectors`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await updateTaskPolicy(db, s.taskId, {
          deliveryCode: "not_required",
          validationEffort: "off",
        });
        const topology = await createValidatorTopology(db, s, { count: 1 });
        const result = await seedSubmittedResultV2(db, s.taskId);
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator missing");
        const opened = await openRound(db, {
          target: {
            kind: "result",
            taskId: s.taskId,
            resultId: result.resultId,
            attemptId: result.attemptId,
          },
          requester: { kind: "system", validatorOwnerTaskId: s.taskId },
          passes: [{ roleSlug: roleSlug(validator.roleName), assignment: "Review the Result" }],
        });
        const state = await resolveTaskState(db, s.taskId);
        const action = state?.availableActions.find(
          (action) =>
            action.kind === (decision === "accept" ? "accept_deliverable" : "reject_deliverable") &&
            action.ownerId === result.attemptId,
        );
        if (!action) throw new Error("member review action missing");
        const input = {
          taskId: s.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          actorUserId: s.userId,
          commandId: `transaction-member-${decision}`,
          action: toTaskAvailableAction(action),
          feedback: "Please expand the explanation.",
          authorControlledFeedback: "Please expand the explanation.",
          browserDelivery: {
            scope: "task" as const,
            commentCount: 0,
            feedback: "Please expand the explanation.",
          },
        };
        if (decision === "changes_requested") await prevalidateMemberResultChanges(db, input);
        const committed = await withResultInputInvalidationDrain(db, () =>
          withNotificationPublicationTransaction(db, async (tx) => {
            const prepared = await prepareResultReviewTransaction(tx, { ...input, decision });
            expect(prepared.cycle).toBe(state?.cycle);
            expect(prepared.cancellationRequest?.roundId).toBe(opened.roundId);
            expect(prepared.validatorAgentIds).toContain(validator.agent.id);
            expect(
              await tx
                .select()
                .from(resultReviews)
                .where(eq(resultReviews.attemptId, result.attemptId)),
            ).toHaveLength(0);
            await prelockResultReviewTransaction(tx, prepared);
            const value =
              decision === "accept"
                ? await acceptResultAsMemberInTransaction(tx, input)
                : await requestResultChangesAsMemberInTransaction(tx, input);
            expect(value.postcommit.length).toBeGreaterThan(0);
            expect(vi.mocked(dispatchPendingInputsForAgent)).not.toHaveBeenCalled();
            return value;
          }),
        );
        expect(committed.outcome).toMatchObject({ decision, replayed: false });
        const [attempt] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attemptId));
        expect(attempt?.state).toBe(decision === "accept" ? "accepted" : "changes_requested");
        const passes = await db
          .select()
          .from(validations)
          .where(eq(validations.roundId, opened.roundId));
        expect(passes.length).toBeGreaterThan(0);
        expect(passes.every((pass) => pass.status === "cancelled")).toBe(true);
        if (decision === "changes_requested") {
          const queued = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, result.attemptId));
          expect(queued).toHaveLength(1);
          expect(queued[0]?.payload).toBe(input.feedback);
        }
        await publishResultReviewPostcommit(db, committed.postcommit);
        const replay = await withNotificationPublicationTransaction(db, (tx) =>
          decision === "accept"
            ? acceptResultAsMemberInTransaction(tx, input)
            : requestResultChangesAsMemberInTransaction(tx, input),
        );
        expect(replay.outcome).toEqual({ ...committed.outcome, replayed: true });
        expect(replay.postcommit).toEqual([]);
        expect(
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, result.attemptId)),
        ).toHaveLength(1);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    });

    it(`${decision} rolls back the receipt, lifecycle, and queued feedback with the outer transaction`, async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await updateTaskPolicy(db, s.taskId, {
          deliveryCode: "not_required",
          validationEffort: "off",
        });
        const result = await seedSubmittedResultV2(db, s.taskId);
        const state = await resolveTaskState(db, s.taskId);
        const action = state?.availableActions.find(
          (action) =>
            action.kind === (decision === "accept" ? "accept_deliverable" : "reject_deliverable") &&
            action.ownerId === result.attemptId,
        );
        if (!action) throw new Error("member review action missing");
        const input = {
          taskId: s.taskId,
          ...result,
          actorUserId: s.userId,
          commandId: `rollback-${decision}`,
          action: toTaskAvailableAction(action),
          feedback: "More detail needed",
        };
        await expect(
          withNotificationPublicationTransaction(db, async (tx) => {
            const value =
              decision === "accept"
                ? await acceptResultAsMemberInTransaction(tx, input)
                : await requestResultChangesAsMemberInTransaction(tx, input);
            expect(value.postcommit.length).toBeGreaterThan(0);
            throw new RolledBack();
          }),
        ).rejects.toBeInstanceOf(RolledBack);
        const [attempt] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attemptId));
        expect(attempt?.state).toBe("submitted");
        expect(
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, result.attemptId)),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, result.attemptId)),
        ).toHaveLength(0);
        expect((await resolveTaskState(db, s.taskId))?.revision).toBe(state?.revision);
        expect(vi.mocked(dispatchPendingInputsForAgent)).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  }
});
